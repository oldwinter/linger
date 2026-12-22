import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { appNames } from "./runtime-app-names";
import { runtimeDiagnosticsLingerxMessages as m } from "./runtime-diagnostics-lingerx.messages";

export interface EmptyCatalogDiagnosticInput {
  readonly availabilityReason?: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly runtimeType?: TeamHubLocalRuntimeType;
}

export type EmptyCatalogDiagnosticMatch =
  | {
      readonly appName: string | undefined;
      readonly kind: "empty_model_catalog";
      readonly rawDiagnostic: string | undefined;
    }
  | {
      readonly kind: "none";
    };

export interface FormattedEmptyCatalogDiagnostic {
  readonly kind: "empty_model_catalog";
  readonly message: string;
  readonly rawDiagnostic: string | undefined;
}

const EMPTY_CATALOG_CODES = new Set([
  "catalog_empty",
  "empty_catalog",
  "no_selectable_models",
  "runtime_empty_catalog",
  "runtime_no_selectable_models",
]);

const DIAGNOSTIC_WRAPPER_CODES = new Set([
  "runtime_diagnostic_failed",
  "runtime_error",
]);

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

const GENERIC_EMPTY_CATALOG_RE =
  /^(?:(?:model\s*list|model\/list|catalog)\s+)?returned\s+no\s+(?:selectable|available)\s+models$|^no\s+(?:selectable|available)\s+models(?:\s+returned)?$/u;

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

function appNameFromRuntimeAlias(alias: string): string | undefined {
  const runtimeType = RUNTIME_ALIAS_TO_TYPE[alias];
  return runtimeType ? appNames[runtimeType] : undefined;
}

function appNameFromRuntimeType(
  runtimeType: TeamHubLocalRuntimeType | undefined,
): string | undefined {
  return runtimeType ? appNames[runtimeType] : undefined;
}

/**
 * Matches local runtime empty-model-catalog diagnostics (both structured empty
 * catalog codes and canonical daemon prose such as
 * `"Antigravity returned no selectable models"`) without swallowing unrelated
 * error codes or specific cause details like auth, quota, or rate limits.
 */
export function matchEmptyCatalogDiagnostic(
  input: EmptyCatalogDiagnosticInput,
): EmptyCatalogDiagnosticMatch {
  const codes = [
    normalizeCode(input.errorCode),
    normalizeCode(input.availabilityReason),
  ].filter((code): code is string => code !== undefined);

  const hasUnrelatedSpecificCode = codes.some(
    (code) =>
      !EMPTY_CATALOG_CODES.has(code) && !DIAGNOSTIC_WRAPPER_CODES.has(code),
  );
  if (hasUnrelatedSpecificCode) {
    return { kind: "none" };
  }

  const parsedMessage = normalizeMessage(input.message);
  const namedMatch = parsedMessage
    ? NAMED_EMPTY_CATALOG_RE.exec(parsedMessage.normalized)
    : null;
  const namedApp = namedMatch?.[1]
    ? appNameFromRuntimeAlias(namedMatch[1])
    : undefined;

  if (codes.some((code) => EMPTY_CATALOG_CODES.has(code))) {
    return {
      appName: namedApp ?? appNameFromRuntimeType(input.runtimeType),
      kind: "empty_model_catalog",
      rawDiagnostic: parsedMessage?.trimmed,
    };
  }

  if (!parsedMessage) {
    return { kind: "none" };
  }

  if (namedMatch) {
    return {
      appName: namedApp ?? appNameFromRuntimeType(input.runtimeType),
      kind: "empty_model_catalog",
      rawDiagnostic: parsedMessage.trimmed,
    };
  }

  if (GENERIC_EMPTY_CATALOG_RE.test(parsedMessage.normalized)) {
    return {
      appName: appNameFromRuntimeType(input.runtimeType),
      kind: "empty_model_catalog",
      rawDiagnostic: parsedMessage.trimmed,
    };
  }

  return { kind: "none" };
}

/**
 * Formats an empty-model-catalog diagnostic in the active UI language while
 * preserving the original raw diagnostic string for optional technical details.
 */
export function formatEmptyCatalogDiagnostic(
  input: EmptyCatalogDiagnosticInput,
  t: Translate,
): FormattedEmptyCatalogDiagnostic | undefined {
  const match = matchEmptyCatalogDiagnostic(input);
  if (match.kind === "none") return undefined;

  const message = match.appName
    ? t(m.emptyCatalogWithApp, { app: match.appName })
    : t(m.emptyCatalogGeneric);
  const rawDiagnostic =
    match.rawDiagnostic && match.rawDiagnostic !== message
      ? match.rawDiagnostic
      : undefined;

  return {
    kind: "empty_model_catalog",
    message,
    rawDiagnostic,
  };
}
