import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { appNames } from "./runtime-app-names";
import { runtimeDiagnosticsLingerxMessages as m } from "./runtime-diagnostics-lingerx.messages";

export type StructuredCatalogDiagnosticCode =
  | "RUNTIME_PROXY_UNREACHABLE"
  | "RUNTIME_CATALOG_UPSTREAM_FAILED"
  | "RUNTIME_CATALOG_TIMEOUT"
  | "RUNTIME_CATALOG_EMPTY"
  | "RUNTIME_CATALOG_STALE";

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

export interface FormattedCatalogDiagnostic {
  readonly code?: StructuredCatalogDiagnosticCode;
  readonly kind: "catalog_diagnostic" | "empty_model_catalog";
  readonly message: string;
  readonly rawDiagnostic: string | undefined;
  readonly stale: boolean;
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

function normalizeStructuredCatalogCode(
  value: string | undefined,
): StructuredCatalogDiagnosticCode | undefined {
  const normalized = value?.trim().toUpperCase();
  switch (normalized) {
    case "RUNTIME_PROXY_UNREACHABLE":
    case "RUNTIME_CATALOG_UPSTREAM_FAILED":
    case "RUNTIME_CATALOG_TIMEOUT":
    case "RUNTIME_CATALOG_EMPTY":
    case "RUNTIME_CATALOG_STALE":
      return normalized;
    default:
      return undefined;
  }
}

/**
 * Resolves actionable localized messaging for structured runtime model-catalog
 * diagnostic codes first, falling back to legacy empty-catalog prose matching
 * for older Daemons that emit `RUNTIME_DIAGNOSTIC_FAILED`.
 */
export function formatCatalogDiagnostic(
  input: EmptyCatalogDiagnosticInput,
  t: Translate,
): FormattedCatalogDiagnostic | null {
  const code = normalizeStructuredCatalogCode(input.errorCode);
  if (code) {
    const app = input.runtimeType ? appNames[input.runtimeType] : "Runtime";
    let message: string;
    let stale = false;
    switch (code) {
      case "RUNTIME_PROXY_UNREACHABLE":
        message = t(m.proxyUnreachable);
        break;
      case "RUNTIME_CATALOG_UPSTREAM_FAILED":
        message = t(m.catalogUpstreamFailedWithApp, { app });
        break;
      case "RUNTIME_CATALOG_TIMEOUT":
        message = t(m.catalogTimeoutWithApp, { app });
        break;
      case "RUNTIME_CATALOG_EMPTY":
        message = t(m.emptyCatalogWithApp, { app });
        break;
      case "RUNTIME_CATALOG_STALE":
        message = t(m.catalogStaleWithApp, { app });
        stale = true;
        break;
    }
    const trimmedRaw = input.message?.trim();
    const rawDiagnostic =
      trimmedRaw && trimmedRaw !== message ? trimmedRaw : undefined;
    return {
      code,
      kind: "catalog_diagnostic",
      message,
      rawDiagnostic,
      stale,
    };
  }

  const legacy = formatEmptyCatalogDiagnostic(input, t);
  if (!legacy) return null;
  return {
    kind: "empty_model_catalog",
    message: legacy.message,
    rawDiagnostic: legacy.rawDiagnostic,
    stale: false,
  };
}
