import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { appNames } from "./runtime-app-names";
import { runtimeDiagnosticsLingerxMessages as m } from "./runtime-diagnostics-lingerx.messages";

export interface EmptyCatalogDiagnosticInput {
  readonly availabilityReason?: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly runtimeStatus?: string;
  readonly runtimeType?: TeamHubLocalRuntimeType;
}

export interface EmptyCatalogDiagnosticMatch {
  readonly appName: string;
  readonly kind: "empty_model_catalog";
  readonly rawDiagnostic: string;
}

export interface FormattedEmptyCatalogDiagnostic {
  readonly kind: "empty_model_catalog";
  readonly message: string;
  readonly rawDiagnostic: string | undefined;
}

// Legacy presentation-only mapping: current daemon probes report empty catalogs
// through OpenAPI's generic `RUNTIME_DIAGNOSTIC_FAILED` / `runtime_error`
// carriers rather than a dedicated error code. Never use this matcher to drive
// business state, dismissal signatures, or cross-runtime identity overrides.
const RUNTIME_ALIAS_TO_TYPE: Readonly<Record<string, TeamHubLocalRuntimeType>> =
  {
    antigravity: "antigravity",
    claude: "claude",
    "claude code": "claude",
    codex: "codex",
    cursor: "cursor",
    "cursor cli": "cursor",
    "deepseek harness": "dsh",
    dsh: "dsh",
    gemini: "gemini",
    "gemini cli": "gemini",
    hermes: "hermes",
    opencode: "opencode",
    pi: "pi",
  };

const NAMED_EMPTY_CATALOG_RE =
  /^(antigravity|codex|claude(?:\s+code)?|pi|gemini(?:\s+cli)?|cursor(?:\s+cli)?|opencode|hermes|deepseek\s+harness|dsh)(?:\s+(?:catalog|model\s*list|model\/list))?\s+returned\s+no\s+(?:selectable|available)\s+models$/u;

function normalizeCode(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase().replace(/[\s-]+/gu, "_");
}

function normalizeMessage(value: string | undefined): {
  readonly normalized: string;
  readonly trimmed: string;
} | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const normalized = trimmed
    .replace(/\s+/gu, " ")
    .replace(/[.!\u3002;]+$/u, "")
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  return { normalized, trimmed };
}

/**
 * Presentation-only matcher for legacy daemon empty-model-catalog prose (such
 * as `"Antigravity returned no selectable models"`) emitted inside OpenAPI's
 * `RUNTIME_DIAGNOSTIC_FAILED` / `runtime_error` error carriers.
 *
 * Returns `null` unless all of the following hold:
 * 1. An explicit diagnostic/error context is present and no unrelated code or
 *    non-error runtime status is set.
 * 2. The diagnostic prose matches a canonical runtime-prefixed empty-catalog
 *    message (bare contextless prose like `"No available models"` is rejected).
 * 3. When a structured `runtimeType` is supplied, the runtime named in prose
 *    must match it exactly (English prose can never override `runtimeType`).
 */
export function matchEmptyCatalogDiagnostic(
  input: EmptyCatalogDiagnosticInput,
): EmptyCatalogDiagnosticMatch | null {
  const normalizedErrorCode = normalizeCode(input.errorCode);
  const normalizedReason = normalizeCode(input.availabilityReason);
  const normalizedStatus = normalizeCode(input.runtimeStatus);

  if (
    normalizedErrorCode !== undefined &&
    normalizedErrorCode !== "runtime_diagnostic_failed"
  ) {
    return null;
  }
  if (normalizedReason !== undefined && normalizedReason !== "runtime_error") {
    return null;
  }
  if (normalizedStatus !== undefined && normalizedStatus !== "error") {
    return null;
  }

  const hasDiagnosticContext =
    normalizedErrorCode === "runtime_diagnostic_failed" ||
    normalizedReason === "runtime_error" ||
    normalizedStatus === "error";
  if (!hasDiagnosticContext) {
    return null;
  }

  const parsedMessage = normalizeMessage(input.message);
  if (!parsedMessage) {
    return null;
  }

  const namedMatch = NAMED_EMPTY_CATALOG_RE.exec(parsedMessage.normalized);
  const matchedAlias = namedMatch?.[1];
  if (!matchedAlias) {
    return null;
  }

  const messageRuntimeType = RUNTIME_ALIAS_TO_TYPE[matchedAlias];
  if (!messageRuntimeType) {
    return null;
  }
  if (
    input.runtimeType !== undefined &&
    input.runtimeType !== messageRuntimeType
  ) {
    return null;
  }

  return {
    appName: appNames[input.runtimeType ?? messageRuntimeType],
    kind: "empty_model_catalog",
    rawDiagnostic: parsedMessage.trimmed,
  };
}

/**
 * Formats a recognized empty-model-catalog diagnostic in the active UI language
 * for display only, while preserving the raw diagnostic for optional details.
 */
export function formatEmptyCatalogDiagnostic(
  input: EmptyCatalogDiagnosticInput,
  t: Translate,
): FormattedEmptyCatalogDiagnostic | null {
  const match = matchEmptyCatalogDiagnostic(input);
  if (!match) return null;

  const message = t(m.emptyCatalogWithApp, { app: match.appName });
  const rawDiagnostic =
    match.rawDiagnostic !== message ? match.rawDiagnostic : undefined;

  return {
    kind: "empty_model_catalog",
    message,
    rawDiagnostic,
  };
}
