import {
  BYOK_PROTOCOL_ENDPOINTS,
  DEFAULT_BYOK_PATH,
  normalizeByokBaseUrl,
  normalizeByokPath,
  validByokPath,
} from "@linger/service-kit/byok-endpoint";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Translate } from "@/i18n/language";

import { localModelsMessages as m } from "./local-models.messages";
import { contextThousands } from "./local-models-rules";
import { sanitizeByokDisplayName } from "./locmodel-ux-lingerx/byok-alias-helpers";
import type {
  ModelSourceRuntime,
  ModelSourceStatus,
} from "./model-source-queries";

type Schemas = components["schemas"];
type ByokProtocol = Schemas["ByokProtocol"];

const protocolEntries: readonly (readonly [ByokProtocol, string])[] = [
  ["openai-chat", BYOK_PROTOCOL_ENDPOINTS["openai-chat"]],
  ["openai-responses", BYOK_PROTOCOL_ENDPOINTS["openai-responses"]],
  ["anthropic", BYOK_PROTOCOL_ENDPOINTS.anthropic],
];

export interface ByokParsedUrl {
  readonly baseUrl: string;
  readonly endpoint: string;
  readonly explicitEndpoint: boolean;
  readonly origin: string;
  readonly path: string;
  readonly protocol: ByokProtocol;
  readonly runtime: ModelSourceRuntime;
}

export interface ParseByokUrlOptions {
  readonly preserveEmptyEndpointForUrl?: string;
  readonly preserveProtocol?: ByokProtocol;
  readonly preserveSaved?: {
    readonly baseUrl: string;
    readonly endpoint: string;
    readonly fullUrl: string;
    readonly path: string;
    readonly protocol?: ByokProtocol;
  };
}

/** Trims surrounding whitespace and trailing slashes from a full BYOK URL. */
export function normalizeByokFullUrl(value: string): string {
  return typeof value === "string" ? value.trim().replace(/\/+$/u, "") : "";
}

/** Joins a saved BYOK base URL, path, and endpoint into one full URL string. */
export function formatByokFullUrl(
  saved:
    | Pick<ModelSourceStatus["byok"], "base_url" | "endpoint" | "path">
    | null
    | undefined,
): string {
  if (!saved || typeof saved !== "object") return "";
  const base = normalizeByokBaseUrl(
    typeof saved.base_url === "string" ? saved.base_url : "",
  );
  if (!base) return "";
  const path = normalizeByokPath(
    typeof saved.path === "string" ? saved.path : "",
  );
  const endpoint = normalizeByokPath(
    typeof saved.endpoint === "string" ? saved.endpoint : "",
  );
  return `${base}${path}${endpoint}`;
}

function isAnthropicHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "anthropic.com" || lower.endsWith(".anthropic.com");
}

/**
 * Splits a single user-entered BYOK URL into the wire fields TeamHub and
 * Linger's built-in Pi runtime expect (`base_url`, `path`, `endpoint`,
 * `protocol`). BYOK always runs directly on Pi regardless of API protocol.
 * Returns null when the input is not a clean http(s) URL without query,
 * hash, or embedded credentials.
 */
export function parseByokFullUrl(
  rawUrl: string,
  options?: ParseByokUrlOptions,
): ByokParsedUrl | null {
  const normalized = normalizeByokFullUrl(rawUrl);
  if (!normalized || /[\s?#\\]/u.test(normalized)) return null;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;

  const rawPathname = parsed.pathname.replace(/\/+$/u, "");

  // When the displayed full URL matches the already-saved BYOK URL verbatim,
  // reuse the stored (base_url, path, endpoint, protocol) tuple without
  // re-splitting empty or custom endpoints.
  if (
    options?.preserveSaved &&
    normalized === normalizeByokFullUrl(options.preserveSaved.fullUrl)
  ) {
    const savedBase = normalizeByokBaseUrl(options.preserveSaved.baseUrl);
    const savedPath = normalizeByokPath(options.preserveSaved.path);
    const savedEndpoint = normalizeByokPath(options.preserveSaved.endpoint);
    let savedOrigin: string;
    try {
      savedOrigin = savedBase ? new URL(savedBase).origin : "";
    } catch {
      savedOrigin = "";
    }
    if (
      savedBase &&
      savedOrigin === parsed.origin &&
      validByokPath(savedPath) &&
      validByokPath(savedEndpoint)
    ) {
      return {
        baseUrl: savedBase,
        endpoint: savedEndpoint,
        explicitEndpoint: true,
        origin: parsed.origin,
        path: savedPath,
        protocol:
          options.preserveSaved.protocol ??
          options.preserveProtocol ??
          (isAnthropicHostname(parsed.hostname) ? "anthropic" : "openai-chat"),
        runtime: "pi",
      };
    }
  }

  if (
    options?.preserveEmptyEndpointForUrl &&
    normalized === normalizeByokFullUrl(options.preserveEmptyEndpointForUrl)
  ) {
    if (!validByokPath(rawPathname)) return null;
    return {
      baseUrl: parsed.origin,
      endpoint: "",
      explicitEndpoint: true,
      origin: parsed.origin,
      path: rawPathname,
      protocol:
        options.preserveProtocol ??
        (isAnthropicHostname(parsed.hostname) ? "anthropic" : "openai-chat"),
      runtime: "pi",
    };
  }

  const matchedSuffix = protocolEntries.find(([, suffix]) =>
    rawPathname.endsWith(suffix),
  );

  let path: string;
  let endpoint: string;
  let protocol: ByokProtocol;
  let explicitEndpoint: boolean;

  if (matchedSuffix) {
    [protocol, endpoint] = matchedSuffix;
    path = rawPathname.slice(0, -endpoint.length);
    explicitEndpoint = true;
  } else {
    path = rawPathname || DEFAULT_BYOK_PATH;
    protocol = isAnthropicHostname(parsed.hostname)
      ? "anthropic"
      : "openai-chat";
    endpoint = BYOK_PROTOCOL_ENDPOINTS[protocol];
    explicitEndpoint = false;
  }

  if (!validByokPath(path) || !validByokPath(endpoint)) return null;

  return {
    baseUrl: parsed.origin,
    endpoint,
    explicitEndpoint,
    origin: parsed.origin,
    path,
    protocol,
    runtime: "pi",
  };
}

/** Independent Kit and standard discovery share one origin and the /v1 API root. */
export function parseHostedUrl(raw: string) {
  const parsed = parseByokFullUrl(raw);
  if (
    !parsed ||
    parsed.path !== DEFAULT_BYOK_PATH ||
    parsed.protocol !== "openai-chat"
  )
    return null;
  // DNS resolution and the private-network HTTP policy belong to the
  // Computer making the request, just as they do for BYOK.
  return parsed;
}

export interface ByokDraftState {
  aliasIntent?: "clear" | "set";
  audio?: boolean;
  apiKey: string;
  displayName?: string;
  editing: boolean;
  modelId: string;
  urlValue: string;
}

export function savedEndpoint(
  status: ModelSourceStatus,
  hosted: boolean,
): ModelSourceStatus["byok"] {
  const candidate = hosted ? status.self_hosted?.endpoint : status.byok;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    return candidate;
  }
  return { configured: false, key_saved: false };
}

export function initialByokDraft(
  status: ModelSourceStatus,
  hosted = false,
): ByokDraftState {
  const saved = savedEndpoint(status, hosted);
  const initialUrl = hosted
    ? typeof saved.base_url === "string"
      ? saved.base_url
      : ""
    : formatByokFullUrl(saved);
  const initialModelId =
    typeof saved.model_id === "string" ? saved.model_id : "";
  const initialDisplayName = hosted
    ? ""
    : typeof saved.display_name === "string"
      ? saved.display_name
      : "";
  const hasSavedConfig = Boolean(
    saved.configured && initialUrl && initialModelId,
  );
  return {
    ...(hosted ? { audio: status.self_hosted?.audio ?? false } : {}),
    apiKey: "",
    ...(hosted ? {} : { displayName: initialDisplayName }),
    editing: !hasSavedConfig,
    modelId: initialModelId,
    urlValue: initialUrl,
  };
}

export function isByokDraftDirty(
  draft: ByokDraftState,
  status: ModelSourceStatus,
  hosted = false,
): boolean {
  if (!draft.editing) return false;
  const baseline = initialByokDraft(status, hosted);
  return (
    draft.urlValue !== baseline.urlValue ||
    draft.modelId !== baseline.modelId ||
    draft.apiKey !== baseline.apiKey ||
    draft.audio !== baseline.audio ||
    (!hosted &&
      (Boolean(draft.aliasIntent) ||
        sanitizeByokDisplayName(draft.displayName) !==
          sanitizeByokDisplayName(baseline.displayName)))
  );
}

/** A context window as the BYOK form shows it. */
export function byokContextLabel(tokens: number, t: Translate) {
  const thousands = contextThousands(tokens);
  return thousands === undefined
    ? t(m.byokContextTokens, { tokens })
    : t(m.byokContextKilo, { thousands });
}
