// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type { useT } from "@/i18n/use-translation";

import { browserEnvMessages as bm } from "./browser-env-lingerx.messages";

type TranslateFn = ReturnType<typeof useT>;

export interface BrowserEnvErrorContext {
  readonly domain?: string;
  readonly rejectedDomains?: readonly string[];
  readonly fallback?: "env" | "cookie";
}

/**
 * Maps structured daemon and Desktop IPC error codes to localized copy so raw
 * English backend strings never leak into non-English UIs.
 */
export function resolveBrowserEnvErrorMessage(
  t: TranslateFn,
  code: string | undefined,
  context?: BrowserEnvErrorContext,
): string {
  switch (code) {
    case "ENV_LIMIT_REACHED":
      return t(bm.errorLimitReached);
    case "ENV_NAME_EXISTS":
      return t(bm.errorNameExists);
    case "INVALID_ENV_NAME":
      return t(bm.errorNameInvalid);
    case "RESERVED_ENV_NAME":
      return t(bm.errorNameReserved);
    case "INVALID_ENV_COLOR":
      return t(bm.errorColorInvalid);
    case "DEFAULT_ENV_PROTECTED":
      return t(bm.errorDefaultProtected);
    case "BROWSER_ENV_NOT_FOUND":
    case "INVALID_ENV_ID":
      return t(bm.errorEnvNotFound);
    case "ENV_STOP_FAILED":
      return t(bm.errorEnvStopFailed);
    case "PREVIEW_PARTITION_CLEAR_FAILED":
      return t(bm.errorPreviewClearFailed);
    case "PREVIEW_COOKIE_WRITE_FAILED":
      return t(bm.errorPreviewCookieWriteFailed);
    case "DAEMON_UNREACHABLE":
    case "UNSUPPORTED":
    case "IPC_ERROR":
      return t(bm.errorServiceUnavailable);
    case "INVALID_DOMAIN":
      return t(bm.errorCookieInvalidDomain);
    case "PAYLOAD_TOO_LARGE":
      return t(bm.errorCookiePayloadTooLarge);
    case "EMPTY_COOKIE_TEXT":
      return t(bm.errorCookieEmpty);
    case "INVALID_COOKIE_FORMAT":
      return t(bm.errorCookieInvalidFormat);
    case "NO_COOKIES_FOUND":
    case "NO_VALID_COOKIES":
      return t(bm.errorCookieNoneFound);
    case "TOO_MANY_COOKIES":
      return t(bm.errorCookieTooMany);
    case "COOKIE_DOMAIN_MISMATCH": {
      const domain = context?.domain?.trim() || "";
      const rejected = context?.rejectedDomains?.filter(Boolean) ?? [];
      if (domain && rejected.length > 0) {
        return t(bm.errorCookieDomainMismatch, {
          domain,
          rejected: rejected.join(", "),
        });
      }
      return t(bm.errorCookieDomainMismatchGeneric, {
        domain: domain || "—",
      });
    }
    default:
      return context?.fallback === "cookie"
        ? t(bm.errorCookieImportGeneric)
        : t(bm.errorGeneric);
  }
}

/**
 * Maps internal cookie parser format identifiers (`json`, `netscape`,
 * `header`) to human-readable localized labels.
 */
export function resolveCookieImportFormatLabel(
  t: TranslateFn,
  format: string | undefined,
): string {
  switch (format?.trim().toLowerCase()) {
    case "json":
      return t(bm.formatJson);
    case "netscape":
      return t(bm.formatNetscape);
    case "header":
      return t(bm.formatHeader);
    default:
      return t(bm.formatText);
  }
}
