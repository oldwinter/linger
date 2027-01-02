import { randomBytes } from "node:crypto";

import { z } from "zod";

import {
  normalizeRelayCertPinSha256,
  RELAY_CHAIN_IPC,
  RELAY_CHAIN_MAX_ENABLED,
  RELAY_CHAIN_MAX_STORED,
  RELAY_CHAIN_PER_HOST_TIMEOUT_MS,
  validateRelayEndpointUrl,
  type RelayChainEntryView,
  type RelayChainFailureCode,
  type RelayChainResult,
  type RelayChainSnapshot,
} from "../shared/relay-chain-lingerx.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import {
  persistSidecarSnapshotMetadataConfined,
  readAllKeychainTokensConfined,
  RELAY_ID_RE,
  removeKeychainTokenConfined,
  rollbackKeychainTokenConfined,
  storeKeychainTokenConfined,
} from "./desktop-ipc-relay-chain-secrets-lingerx.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import { hasControlChars } from "./navigation.js";

const MAX_AUTH_TOKEN_CHARS = 2048;
const MAX_LABEL_CHARS = 64;
const CONTROL_TIMEOUT_MS = 4_000;
const PROBE_TIMEOUT_MS = RELAY_CHAIN_PER_HOST_TIMEOUT_MS + 2_000;
const IPV4_LITERAL_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

const noControl = (value: string): boolean => !hasControlChars(value);

const addInputSchema = z
  .object({
    id: z.string().refine(noControl).trim().regex(RELAY_ID_RE).optional(),
    label: z.string().refine(noControl).trim().max(MAX_LABEL_CHARS).optional(),
    url: z.string().refine(noControl).trim().min(1).max(512),
    enabled: z.boolean().optional(),
    certPinSha256: z.string().refine(noControl).trim().max(128).optional(),
    authToken: z
      .string()
      .refine(noControl)
      .max(MAX_AUTH_TOKEN_CHARS)
      .optional(),
  })
  .strict();

const removeInputSchema = z
  .object({
    id: z.string().trim().regex(RELAY_ID_RE),
  })
  .strict();

const setEnabledInputSchema = z
  .object({
    id: z.string().trim().regex(RELAY_ID_RE),
    enabled: z.boolean(),
  })
  .strict();

const reorderInputSchema = z
  .object({
    ids: z
      .array(z.string().trim().regex(RELAY_ID_RE))
      .max(RELAY_CHAIN_MAX_STORED),
  })
  .strict();

const setPolicyInputSchema = z
  .object({
    policy: z.enum(["priority", "auto_best_latency"]),
  })
  .strict();

const updateEndpointInputSchema = z
  .object({
    id: z.string().refine(noControl).trim().regex(RELAY_ID_RE),
    url: z.string().refine(noControl).trim().min(1).max(512),
    certPinSha256: z.string().refine(noControl).trim().max(128).optional(),
    clearPin: z.boolean().optional(),
    authToken: z
      .string()
      .refine(noControl)
      .max(MAX_AUTH_TOKEN_CHARS)
      .optional(),
    clearAuthToken: z.boolean().optional(),
  })
  .strict();

const teamHubRelaySchema = z
  .object({
    id: z.string().min(1).max(64),
    label: z.string().max(64),
    url: z.string().min(1).max(512),
    enabled: z.boolean(),
    priority: z.number().int().min(0).max(RELAY_CHAIN_MAX_STORED),
    bare_ip: z.boolean(),
    pinned: z.boolean(),
    cert_pin_sha256: z.string().max(128).optional(),
    has_auth_token: z.boolean(),
    auth_token_needs_reentry: z.boolean().optional(),
    active: z.boolean(),
    connected: z.boolean(),
    health: z.enum([
      "unknown",
      "healthy",
      "degraded",
      "unreachable",
      "pin_mismatch",
      "pin_required",
      "timeout",
    ]),
    rtt_ms: z.number().int().min(0),
    last_probed_at: z.string().max(64).optional(),
    last_error_code: z.string().max(64).optional(),
    observed_cert_sha256: z.string().max(128).optional(),
    updated_at: z.string().max(64).optional(),
  })
  .strict();

const teamHubStatusSchema = z
  .object({
    selection_policy: z.enum(["priority", "auto_best_latency"]),
    active_relay_id: z.string().max(64).optional(),
    max_stored_relays: z.number().int().min(1).max(RELAY_CHAIN_MAX_STORED),
    max_enabled_relays: z.number().int().min(1).max(RELAY_CHAIN_MAX_ENABLED),
    stored_count: z.number().int().min(0).max(RELAY_CHAIN_MAX_STORED),
    enabled_count: z.number().int().min(0).max(RELAY_CHAIN_MAX_ENABLED),
    per_host_timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(RELAY_CHAIN_PER_HOST_TIMEOUT_MS),
    failback_cooldown_sec: z.number().int().min(1).max(300),
    last_switch_reason: z.string().max(64).optional(),
    last_switch_at: z.string().max(64).optional(),
    relays: z.array(teamHubRelaySchema).max(RELAY_CHAIN_MAX_STORED),
  })
  .strict();

export interface RelayChainHostControl {
  readonly owns: () => Promise<boolean>;
  readonly serverUrl: () => string | undefined;
  readonly token: () => string | undefined;
  readonly storageDir?: () => string | undefined;
  readonly getSafeStorage?: () => SafeStorageBackend | undefined;
}

export type RelayChainRehydrateResult =
  | {
      readonly ok: true;
      readonly hydratedCount: number;
      readonly snapshot?: RelayChainSnapshot;
    }
  | { readonly ok: false; readonly reason: RelayChainFailureCode };

export interface RelayChainIpcController {
  readonly rehydrateSecrets: () => Promise<RelayChainRehydrateResult>;
}

interface NormalizedTeamHubResponse {
  readonly result: RelayChainResult;
  readonly needsSecretRehydration: boolean;
}

function extractRawAuthorityHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) return "";
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const authority = afterScheme.split(/[/?#]/u, 1)[0] ?? "";
  if (!authority) return "";
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return "";
    const afterBracket = authority.slice(closeIdx + 1);
    const portIdx = afterBracket.indexOf(":");
    const suffix = portIdx >= 0 ? afterBracket.slice(0, portIdx) : afterBracket;
    return authority.slice(0, closeIdx + 1) + suffix;
  }
  const colonIdx = authority.indexOf(":");
  return colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
}

function hasTrailingDotIpLiteral(rawUrl: string): boolean {
  const rawHost = extractRawAuthorityHost(rawUrl);
  if (!rawHost.endsWith(".")) return false;
  const stripped = rawHost.replace(/\.+$/u, "").replace(/^\[|\]$/gu, "");
  if (!stripped) return true;
  return (
    IPV4_LITERAL_RE.test(stripped) ||
    (stripped.includes(":") && /^[0-9a-fA-F:.]+$/u.test(stripped))
  );
}

function mapTeamHubErrorCode(code: string): RelayChainFailureCode {
  switch (code) {
    case "relay_limit_exceeded":
      return "relay_limit_exceeded";
    case "enabled_relay_limit_exceeded":
      return "enabled_relay_limit_exceeded";
    case "relay_duplicate":
      return "relay_duplicate";
    case "relay_not_found":
      return "relay_not_found";
    case "relay_pin_invalid":
      return "relay_pin_invalid";
    case "relay_pin_required":
      return "relay_pin_required";
    case "RELAY_PRIVATE_FROM_PHONE":
    case "HOST_CONTROL_REQUIRED":
      return "hostOnly";
    case "invalid_relay_chain":
    case "INVALID_REQUEST":
      return "invalid";
    default:
      return "unavailable";
  }
}

function normalizeTeamHubStatus(raw: unknown): NormalizedTeamHubResponse {
  const parsed = teamHubStatusSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      result: { ok: false, reason: "unavailable" },
      needsSecretRehydration: false,
    };
  }
  const d = parsed.data;
  const needsSecretRehydration = d.relays.some(
    (item) => item.auth_token_needs_reentry === true,
  );
  const relays: RelayChainEntryView[] = d.relays.map((item) => ({
    id: item.id,
    label: item.label,
    url: item.url,
    enabled: item.enabled,
    priority: item.priority,
    bareIp: item.bare_ip,
    pinned: item.pinned,
    ...(item.cert_pin_sha256 ? { certPinSha256: item.cert_pin_sha256 } : {}),
    hasAuthToken: item.has_auth_token,
    active: item.active,
    connected: item.connected,
    health: item.health,
    rttMs: item.rtt_ms,
    ...(item.last_probed_at ? { lastProbedAt: item.last_probed_at } : {}),
    ...(item.last_error_code ? { lastErrorCode: item.last_error_code } : {}),
    ...(item.observed_cert_sha256
      ? { observedCertSha256: item.observed_cert_sha256 }
      : {}),
    ...(item.updated_at ? { updatedAt: item.updated_at } : {}),
  }));
  return {
    needsSecretRehydration,
    result: {
      ok: true,
      snapshot: {
        selectionPolicy: d.selection_policy,
        ...(d.active_relay_id ? { activeRelayId: d.active_relay_id } : {}),
        maxStoredRelays: d.max_stored_relays,
        maxEnabledRelays: d.max_enabled_relays,
        storedCount: d.stored_count,
        enabledCount: d.enabled_count,
        perHostTimeoutMs: d.per_host_timeout_ms,
        failbackCooldownSec: d.failback_cooldown_sec,
        ...(d.last_switch_reason
          ? { lastSwitchReason: d.last_switch_reason }
          : {}),
        ...(d.last_switch_at ? { lastSwitchAt: d.last_switch_at } : {}),
        relays,
      },
    },
  };
}

async function resolveLoopbackTarget(host: RelayChainHostControl): Promise<
  | {
      readonly ok: true;
      readonly baseUrl: URL;
      readonly rawUrl: string;
      readonly token: string;
    }
  | { readonly ok: false; readonly reason: "hostOnly" | "unavailable" }
> {
  const raw = host.serverUrl();
  if (!raw || !(await host.owns()) || raw !== host.serverUrl()) {
    return { ok: false, reason: "hostOnly" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "hostOnly" };
  }
  if (
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    return { ok: false, reason: "hostOnly" };
  }
  const token = host.token();
  if (!token) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: true, baseUrl: url, rawUrl: raw, token };
}

async function requestTeamHubDetailed(
  host: RelayChainHostControl,
  method: "GET" | "PUT" | "POST",
  pathname: "/v0/local/relay-chain" | "/v0/local/relay-chain/probe",
  payload?: Record<string, unknown>,
): Promise<NormalizedTeamHubResponse> {
  try {
    const target = await resolveLoopbackTarget(host);
    if (!target.ok) {
      return { result: target, needsSecretRehydration: false };
    }
    const response = await fetch(new URL(pathname, target.baseUrl), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(
        method === "POST" ? PROBE_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
      ),
      headers: {
        Authorization: `Bearer ${target.token}`,
        "Content-Type": "application/json",
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (target.rawUrl !== host.serverUrl()) {
      return {
        result: { ok: false, reason: "unavailable" },
        needsSecretRehydration: false,
      };
    }
    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const parsedErr = z
        .object({ error: z.object({ code: z.string() }) })
        .safeParse(errorBody);
      if (parsedErr.success) {
        return {
          result: {
            ok: false,
            reason: mapTeamHubErrorCode(parsedErr.data.error.code),
          },
          needsSecretRehydration: false,
        };
      }
      return {
        result: { ok: false, reason: "unavailable" },
        needsSecretRehydration: false,
      };
    }
    const normalized = normalizeTeamHubStatus(await response.json());
    if (normalized.result.ok) {
      await persistSidecarSnapshotMetadataConfined(
        host,
        normalized.result.snapshot,
      );
    }
    return normalized;
  } catch {
    return {
      result: { ok: false, reason: "unavailable" },
      needsSecretRehydration: false,
    };
  }
}

async function requestTeamHub(
  host: RelayChainHostControl,
  method: "GET" | "PUT" | "POST",
  pathname: "/v0/local/relay-chain" | "/v0/local/relay-chain/probe",
  payload?: Record<string, unknown>,
): Promise<RelayChainResult> {
  return (await requestTeamHubDetailed(host, method, pathname, payload)).result;
}

/**
 * Rehydrates encrypted host-local relay auth tokens from Desktop's confined
 * keychain store into TeamHub's in-memory relay-chain secret map.
 */
export async function rehydrateRelayChainSecrets(
  host: RelayChainHostControl,
): Promise<RelayChainRehydrateResult> {
  try {
    const readRes = await readAllKeychainTokensConfined(host);
    if (!readRes.ok) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    const entries = Object.entries(readRes.secrets);
    if (!readRes.found || entries.length === 0) {
      return { ok: true, hydratedCount: 0 };
    }
    const pushed = await requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
      action: "rehydrate_secrets",
      secrets: readRes.secrets,
    });
    if (!pushed.ok) {
      return { ok: false, reason: pushed.reason };
    }
    return {
      ok: true,
      hydratedCount: entries.length,
      snapshot: pushed.snapshot,
    };
  } catch {
    return { ok: false, reason: "keychain_unavailable" };
  }
}

async function handleRelayChainAdd(
  host: RelayChainHostControl,
  rawInput: unknown,
): Promise<RelayChainResult> {
  try {
    rejectForbiddenKeys(rawInput);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const parsed = addInputSchema.safeParse(rawInput);
  if (!parsed.success || hasTrailingDotIpLiteral(parsed.data.url)) {
    return { ok: false, reason: "invalid" };
  }
  const urlCheck = validateRelayEndpointUrl(parsed.data.url);
  if (!urlCheck.ok || !urlCheck.normalized) {
    return { ok: false, reason: "invalid" };
  }
  const normalizedPin =
    parsed.data.certPinSha256 !== undefined
      ? normalizeRelayCertPinSha256(parsed.data.certPinSha256)
      : "";
  if (normalizedPin === null) {
    return { ok: false, reason: "relay_pin_invalid" };
  }
  const authToken = parsed.data.authToken?.trim() ?? "";
  const relayId = parsed.data.id ?? `relay_${randomBytes(6).toString("hex")}`;
  if (authToken) {
    const target = await resolveLoopbackTarget(host);
    if (!target.ok) return target;
    const stored = await storeKeychainTokenConfined(host, relayId, authToken);
    if (!stored.ok) {
      return { ok: false, reason: "keychain_unavailable" };
    }
  }
  const result = await requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
    action: "add",
    id: relayId,
    label: parsed.data.label ?? "",
    url: urlCheck.normalized,
    enabled: parsed.data.enabled ?? true,
    cert_pin_sha256: normalizedPin,
    ...(authToken ? { auth_token: authToken } : {}),
  });
  if (!result.ok && authToken) {
    await rollbackKeychainTokenConfined(host, relayId, authToken);
  }
  return result;
}

async function handleRelayChainUpdateEndpoint(
  host: RelayChainHostControl,
  rawInput: unknown,
): Promise<RelayChainResult> {
  try {
    rejectForbiddenKeys(rawInput);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const parsed = updateEndpointInputSchema.safeParse(rawInput);
  if (!parsed.success || hasTrailingDotIpLiteral(parsed.data.url)) {
    return { ok: false, reason: "invalid" };
  }
  const urlCheck = validateRelayEndpointUrl(parsed.data.url);
  if (!urlCheck.ok || !urlCheck.normalized) {
    return { ok: false, reason: "invalid" };
  }
  const normalizedPin =
    parsed.data.certPinSha256 !== undefined
      ? normalizeRelayCertPinSha256(parsed.data.certPinSha256)
      : "";
  if (normalizedPin === null) {
    return { ok: false, reason: "relay_pin_invalid" };
  }
  const authToken = parsed.data.authToken?.trim() ?? "";
  let previousToken: string | undefined;
  if (authToken) {
    const target = await resolveLoopbackTarget(host);
    if (!target.ok) return target;
    const stored = await storeKeychainTokenConfined(
      host,
      parsed.data.id,
      authToken,
    );
    if (!stored.ok) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    previousToken = stored.previous;
  }
  const result = await requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
    action: "update_endpoint",
    id: parsed.data.id,
    url: urlCheck.normalized,
    cert_pin_sha256: normalizedPin,
    clear_pin: parsed.data.clearPin === true,
    ...(authToken ? { auth_token: authToken } : {}),
    clear_auth_token: parsed.data.clearAuthToken === true,
  });
  if (!result.ok && authToken) {
    await rollbackKeychainTokenConfined(
      host,
      parsed.data.id,
      authToken,
      previousToken,
    );
  }
  if (result.ok && parsed.data.clearAuthToken) {
    await removeKeychainTokenConfined(host, parsed.data.id);
  }
  return result;
}

function parseStrictInput<T>(
  schema: z.ZodType<T>,
  rawInput: unknown,
): { readonly ok: true; readonly data: T } | { readonly ok: false } {
  try {
    rejectForbiddenKeys(rawInput);
  } catch {
    return { ok: false };
  }
  const parsed = schema.safeParse(rawInput);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false };
}

function wrapSanitizedHandler(
  fn: (rawInput: unknown) => Promise<RelayChainResult>,
): (rawInput: unknown) => Promise<RelayChainResult> {
  return async (rawInput: unknown) => {
    try {
      return await fn(rawInput);
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };
}

export function registerRelayChainIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  host: RelayChainHostControl,
): RelayChainIpcController {
  handle(
    RELAY_CHAIN_IPC.relayChainGet,
    wrapSanitizedHandler(async () => {
      const detailed = await requestTeamHubDetailed(
        host,
        "GET",
        "/v0/local/relay-chain",
      );
      if (detailed.result.ok && detailed.needsSecretRehydration) {
        const hydrated = await rehydrateRelayChainSecrets(host);
        if (hydrated.ok && hydrated.snapshot) {
          return { ok: true, snapshot: hydrated.snapshot };
        }
      }
      return detailed.result;
    }),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainAdd,
    wrapSanitizedHandler((rawInput) => handleRelayChainAdd(host, rawInput)),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainRemove,
    wrapSanitizedHandler(async (rawInput) => {
      const parsed = parseStrictInput(removeInputSchema, rawInput);
      if (!parsed.ok) return { ok: false, reason: "invalid" };
      const result = await requestTeamHub(
        host,
        "PUT",
        "/v0/local/relay-chain",
        { action: "remove", id: parsed.data.id },
      );
      if (result.ok) await removeKeychainTokenConfined(host, parsed.data.id);
      return result;
    }),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainSetEnabled,
    wrapSanitizedHandler(async (rawInput) => {
      const parsed = parseStrictInput(setEnabledInputSchema, rawInput);
      if (!parsed.ok) return { ok: false, reason: "invalid" };
      return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
        action: "set_enabled",
        id: parsed.data.id,
        enabled: parsed.data.enabled,
      });
    }),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainReorder,
    wrapSanitizedHandler(async (rawInput) => {
      const parsed = parseStrictInput(reorderInputSchema, rawInput);
      if (!parsed.ok) return { ok: false, reason: "invalid" };
      return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
        action: "reorder",
        ids: parsed.data.ids,
      });
    }),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainSetPolicy,
    wrapSanitizedHandler(async (rawInput) => {
      const parsed = parseStrictInput(setPolicyInputSchema, rawInput);
      if (!parsed.ok) return { ok: false, reason: "invalid" };
      return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
        action: "set_policy",
        policy: parsed.data.policy,
      });
    }),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainUpdateEndpoint,
    wrapSanitizedHandler((rawInput) =>
      handleRelayChainUpdateEndpoint(host, rawInput),
    ),
  );

  handle(
    RELAY_CHAIN_IPC.relayChainProbe,
    wrapSanitizedHandler(async () => {
      const detailed = await requestTeamHubDetailed(
        host,
        "POST",
        "/v0/local/relay-chain/probe",
      );
      if (detailed.result.ok && detailed.needsSecretRehydration) {
        const hydrated = await rehydrateRelayChainSecrets(host);
        if (hydrated.ok && hydrated.hydratedCount > 0) {
          return requestTeamHub(host, "POST", "/v0/local/relay-chain/probe");
        }
      }
      return detailed.result;
    }),
  );

  return {
    rehydrateSecrets: () => rehydrateRelayChainSecrets(host),
  };
}
