import { ManifestError } from "./update-manifest.js";
import type { UpdateFailureCode } from "./update-error.js";

export type UpdateCheckErrorCategory =
  | "timeout"
  | "dns"
  | "http_403"
  | "http_4xx"
  | "http_5xx"
  | "redirect_blocked"
  | "restricted_ip"
  | "tls"
  | "network"
  | "manifest"
  | "unknown";

export const DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD = 3;

export interface UpdateCheckErrorContext {
  readonly url?: URL | string;
  readonly finalUrl?: URL | string;
  readonly httpStatus?: number;
  readonly errorCategory?: UpdateCheckErrorCategory;
}

export interface UpdateCheckDiagnostic {
  readonly message: string;
  readonly url?: string;
  readonly host?: string;
  readonly finalUrl?: string;
  readonly httpStatus?: number;
  readonly errorCategory: UpdateCheckErrorCategory;
}

/**
 * Wraps a failed update HTTP request with structured target and status metadata
 * so check-failure logs always identify the failing URL, host, HTTP status, and
 * failure category without leaking query parameters or embedded credentials.
 */
export class UpdateFetchError extends Error {
  readonly url?: string;
  readonly host?: string;
  readonly finalUrl?: string;
  readonly httpStatus?: number;
  readonly status?: number;
  readonly failureCode?: UpdateFailureCode;
  readonly errorCategory?: UpdateCheckErrorCategory;

  constructor(
    message: string,
    context: UpdateCheckErrorContext & { readonly cause?: unknown } = {},
  ) {
    super(message, context.cause !== undefined ? { cause: context.cause } : {});
    this.name = "UpdateFetchError";
    const parsedUrl = sanitizeDiagnosticUrl(context.url);
    const parsedFinalUrl = sanitizeDiagnosticUrl(context.finalUrl);
    if (parsedUrl) {
      this.url = parsedUrl.url;
      this.host = parsedUrl.host;
    }
    if (parsedFinalUrl) {
      this.finalUrl = parsedFinalUrl.url;
      if (!this.host) this.host = parsedFinalUrl.host;
    }
    if (context.httpStatus !== undefined) {
      this.httpStatus = context.httpStatus;
      this.status = context.httpStatus;
      if (context.httpStatus >= 400) {
        this.failureCode = "server";
      }
    }
    if (context.errorCategory !== undefined) {
      this.errorCategory = context.errorCategory;
      if (
        this.failureCode === undefined &&
        (context.errorCategory === "timeout" ||
          context.errorCategory === "dns" ||
          context.errorCategory === "tls" ||
          context.errorCategory === "network")
      ) {
        this.failureCode = "network";
      }
    }
  }
}

export function sanitizeDiagnosticUrl(
  raw: URL | string | undefined,
): { readonly url: string; readonly host: string } | undefined {
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = raw instanceof URL ? new URL(raw.toString()) : new URL(raw);
  } catch {
    return undefined;
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return {
    url: parsed.toString(),
    host: parsed.host,
  };
}

function errorCodesOf(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current === "object" && current !== null) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code) codes.push(code);
      const name = (current as { name?: unknown }).name;
      if (typeof name === "string" && name) codes.push(name);
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return codes;
}

function extractHttpStatus(message: string): number | undefined {
  const match = /\b(?:returned\s+HTTP|returned|HTTP)\s+(\d{3})\b/i.exec(
    message,
  );
  if (!match?.[1]) return undefined;
  const code = Number(match[1]);
  return Number.isInteger(code) && code >= 100 && code <= 599
    ? code
    : undefined;
}

function classifyHttpStatus(status: number): UpdateCheckErrorCategory {
  if (status === 403) return "http_403";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500 && status < 600) return "http_5xx";
  return "unknown";
}

function isRedirectError(codes: readonly string[], message: string): boolean {
  if (codes.some((code) => code === "ERR_UPDATE_REDIRECT_BLOCKED")) {
    return true;
  }
  return /redirect(?:ed|ion)?|opaqueredirect|ERR_UNSAFE_REDIRECT|ERR_TOO_MANY_REDIRECTS/i.test(
    message,
  );
}

function isRestrictedIpError(codes: readonly string[]): boolean {
  return codes.some(
    (code) =>
      code === "ERR_UPDATE_RESTRICTED_IP" ||
      code === "ERR_UPDATE_RESTRICTED_HOST",
  );
}

function isTimeoutError(codes: readonly string[], message: string): boolean {
  if (
    codes.some(
      (code) =>
        code === "TimeoutError" ||
        code === "ETIMEDOUT" ||
        code === "UND_ERR_CONNECT_TIMEOUT" ||
        code === "UND_ERR_HEADERS_TIMEOUT" ||
        code === "UND_ERR_BODY_TIMEOUT",
    )
  ) {
    return true;
  }
  return /timed?\s*out|due to timeout|ERR_TIMED_OUT|ETIMEDOUT/i.test(message);
}

function isDnsError(codes: readonly string[], message: string): boolean {
  if (
    codes.some(
      (code) =>
        code === "ENOTFOUND" ||
        code === "EAI_AGAIN" ||
        code === "EAI_NONAME" ||
        code === "EAI_NODATA",
    )
  ) {
    return true;
  }
  return /ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message);
}

function isTlsError(codes: readonly string[], message: string): boolean {
  if (
    codes.some(
      (code) =>
        code.startsWith("CERT_") ||
        code.startsWith("ERR_TLS_") ||
        code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
        code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
        code === "SELF_SIGNED_CERT_IN_CHAIN",
    )
  ) {
    return true;
  }
  return /ERR_CERT_|ERR_SSL_|ERR_TLS_|certificate|tls handshake/i.test(message);
}

function isNetworkError(codes: readonly string[], message: string): boolean {
  if (
    codes.some(
      (code) =>
        code === "ECONNREFUSED" ||
        code === "ECONNRESET" ||
        code === "ENETUNREACH" ||
        code === "EHOSTUNREACH" ||
        code === "EPIPE" ||
        code === "ECONNABORTED" ||
        code === "UND_ERR_SOCKET" ||
        code === "UND_ERR_CONNECT",
    )
  ) {
    return true;
  }
  return /ERR_CONNECTION_|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_|ERR_PROXY_|ERR_TUNNEL_CONNECTION_FAILED|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|fetch failed|socket hang up|terminated/i.test(
    message,
  );
}

export function classifyUpdateCheckError(
  error: unknown,
  context: UpdateCheckErrorContext = {},
  options: { readonly plainErrorMessage?: boolean } = {},
): UpdateCheckDiagnostic {
  const fetchErr = error instanceof UpdateFetchError ? error : undefined;
  const message =
    fetchErr !== undefined
      ? fetchErr.message
      : error instanceof ManifestError
        ? error.message
        : options.plainErrorMessage && error instanceof Error
          ? error.message
          : String(error);

  const sanitizedContextUrl = sanitizeDiagnosticUrl(context.url);
  const sanitizedFinalUrl = sanitizeDiagnosticUrl(
    fetchErr?.finalUrl ?? context.finalUrl,
  );
  const url = fetchErr?.url ?? sanitizedContextUrl?.url;
  const host =
    fetchErr?.host ?? sanitizedContextUrl?.host ?? sanitizedFinalUrl?.host;
  const finalUrl = sanitizedFinalUrl?.url;
  const httpStatus =
    fetchErr?.httpStatus ?? context.httpStatus ?? extractHttpStatus(message);

  let errorCategory: UpdateCheckErrorCategory;
  if (fetchErr?.errorCategory) {
    errorCategory = fetchErr.errorCategory;
  } else if (context.errorCategory) {
    errorCategory = context.errorCategory;
  } else if (httpStatus !== undefined) {
    errorCategory = classifyHttpStatus(httpStatus);
  } else {
    const codes = errorCodesOf(error);
    if (isRedirectError(codes, message)) {
      errorCategory = "redirect_blocked";
    } else if (isRestrictedIpError(codes)) {
      errorCategory = "restricted_ip";
    } else if (error instanceof ManifestError) {
      errorCategory = "manifest";
    } else if (isTimeoutError(codes, message)) {
      errorCategory = "timeout";
    } else if (isDnsError(codes, message)) {
      errorCategory = "dns";
    } else if (isTlsError(codes, message)) {
      errorCategory = "tls";
    } else if (isNetworkError(codes, message)) {
      errorCategory = "network";
    } else {
      errorCategory = "unknown";
    }
  }

  return {
    message,
    ...(url ? { url } : {}),
    ...(host ? { host } : {}),
    ...(finalUrl && finalUrl !== url ? { finalUrl } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    errorCategory,
  };
}

export function formatEscalatedCheckDiagnostic(
  diag: UpdateCheckDiagnostic,
  consecutiveFailures: number,
): string {
  const target = diag.url ?? diag.host ?? "update feed";
  const detail =
    diag.httpStatus !== undefined
      ? `HTTP ${diag.httpStatus} (${diag.errorCategory})`
      : diag.errorCategory;
  return `Update check failed ${consecutiveFailures} consecutive times with ${detail} at ${target}: ${diag.message}`;
}
