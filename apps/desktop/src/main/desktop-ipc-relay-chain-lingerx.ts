import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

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
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import { hasControlChars } from "./navigation.js";

const RELAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_AUTH_TOKEN_CHARS = 2048;
const MAX_LABEL_CHARS = 64;
const CONTROL_TIMEOUT_MS = 4_000;
const PROBE_TIMEOUT_MS = RELAY_CHAIN_PER_HOST_TIMEOUT_MS + 2_000;
const RELAY_CHAIN_SIDECAR_FILENAME = "relay-chain-config.json";
const RELAY_CHAIN_SECRETS_FILENAME = "relay-chain-secrets.enc";
const SECRET_ENVELOPE_VERSION = 1;
const SECRET_ENVELOPE_ENCODING = "electron-safe-storage-v1";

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

const secretEnvelopeSchema = z
  .object({
    version: z.literal(SECRET_ENVELOPE_VERSION),
    encoding: z.literal(SECRET_ENVELOPE_ENCODING),
    ciphertextBase64: z.string().min(1).max(65536),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export interface RelayChainHostControl {
  readonly owns: () => Promise<boolean>;
  readonly serverUrl: () => string | undefined;
  readonly token: () => string | undefined;
  readonly storageDir?: () => string | undefined;
  readonly getSafeStorage?: () => SafeStorageBackend | undefined;
}

interface EncryptedSecretMap {
  [relayId: string]: string;
}

async function atomicWriteFile0600(
  targetPath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tempPath, 0o600);
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isUsableSafeStorage(
  backend: SafeStorageBackend | undefined,
): backend is SafeStorageBackend {
  if (
    !backend ||
    typeof backend.isEncryptionAvailable !== "function" ||
    typeof backend.encryptString !== "function" ||
    typeof backend.decryptString !== "function"
  ) {
    return false;
  }
  if (!backend.isEncryptionAvailable()) {
    return false;
  }
  if (typeof backend.getSelectedStorageBackend === "function") {
    const selected = backend.getSelectedStorageBackend();
    if (selected === "basic_text") {
      return false;
    }
  }
  return true;
}

async function readKeychainSecretMap(
  storageDir: string,
  backend: SafeStorageBackend,
): Promise<EncryptedSecretMap> {
  const filePath = path.join(storageDir, RELAY_CHAIN_SECRETS_FILENAME);
  let rawText: string;
  try {
    rawText = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {};
    }
    throw error;
  }
  const parsed = secretEnvelopeSchema.safeParse(JSON.parse(rawText));
  if (!parsed.success) return {};
  const ciphertext = Buffer.from(parsed.data.ciphertextBase64, "base64");
  const plaintext = backend.decryptString(ciphertext);
  const decoded = JSON.parse(plaintext) as unknown;
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return {};
  }
  const out: EncryptedSecretMap = {};
  for (const [k, v] of Object.entries(decoded as Record<string, unknown>)) {
    if (RELAY_ID_RE.test(k) && typeof v === "string" && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

async function writeKeychainSecretMap(
  storageDir: string,
  backend: SafeStorageBackend,
  secrets: EncryptedSecretMap,
  sensitiveSample?: string,
): Promise<boolean> {
  const payload = JSON.stringify(secrets);
  const encrypted = backend.encryptString(payload);
  // Refuse to persist if a broken safeStorage implementation returns plaintext.
  if (
    sensitiveSample &&
    sensitiveSample.length >= 6 &&
    encrypted.includes(Buffer.from(sensitiveSample, "utf8"))
  ) {
    return false;
  }
  if (encrypted.toString("utf8") === payload) {
    return false;
  }
  const envelope = {
    version: SECRET_ENVELOPE_VERSION,
    encoding: SECRET_ENVELOPE_ENCODING,
    ciphertextBase64: encrypted.toString("base64"),
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteFile0600(
    path.join(storageDir, RELAY_CHAIN_SECRETS_FILENAME),
    JSON.stringify(envelope, null, 2),
  );
  return true;
}

async function storeKeychainToken(
  host: RelayChainHostControl,
  relayId: string,
  token: string,
): Promise<{ readonly ok: boolean; readonly previous?: string }> {
  const dir = host.storageDir?.();
  if (!dir) return { ok: false };
  const backend = host.getSafeStorage?.();
  if (!isUsableSafeStorage(backend)) return { ok: false };
  const secrets = await readKeychainSecretMap(dir, backend);
  const previous = secrets[relayId];
  secrets[relayId] = token;
  const ok = await writeKeychainSecretMap(dir, backend, secrets, token);
  return { ok, ...(previous !== undefined ? { previous } : {}) };
}

async function removeKeychainToken(
  host: RelayChainHostControl,
  relayId: string,
): Promise<void> {
  const dir = host.storageDir?.();
  if (!dir) return;
  const backend = host.getSafeStorage?.();
  if (!isUsableSafeStorage(backend)) return;
  try {
    const secrets = await readKeychainSecretMap(dir, backend);
    if (!(relayId in secrets)) return;
    delete secrets[relayId];
    await writeKeychainSecretMap(dir, backend, secrets);
  } catch {
    // Best-effort cleanup; never fail deletion on empty/missing secret store.
  }
}

async function persistSidecarSnapshotMetadata(
  host: RelayChainHostControl,
  snapshot: RelayChainSnapshot,
): Promise<void> {
  const dir = host.storageDir?.();
  if (!dir) return;
  // Strictly non-secret metadata only; auth tokens never touch this file.
  const metadata = {
    version: 1,
    selectionPolicy: snapshot.selectionPolicy,
    activeRelayId: snapshot.activeRelayId,
    perHostTimeoutMs: snapshot.perHostTimeoutMs,
    failbackCooldownSec: snapshot.failbackCooldownSec,
    relays: snapshot.relays.map((entry) => ({
      id: entry.id,
      label: entry.label,
      url: entry.url,
      enabled: entry.enabled,
      priority: entry.priority,
      bareIp: entry.bareIp,
      pinned: entry.pinned,
      certPinSha256: entry.certPinSha256,
      hasAuthToken: entry.hasAuthToken,
      updatedAt: entry.updatedAt,
    })),
  };
  await atomicWriteFile0600(
    path.join(dir, RELAY_CHAIN_SIDECAR_FILENAME),
    JSON.stringify(metadata, null, 2),
  ).catch(() => undefined);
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

function normalizeTeamHubStatus(raw: unknown): RelayChainResult {
  const parsed = teamHubStatusSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: "unavailable" };
  }
  const d = parsed.data;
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

async function requestTeamHub(
  host: RelayChainHostControl,
  method: "GET" | "PUT" | "POST",
  pathname: "/v0/local/relay-chain" | "/v0/local/relay-chain/probe",
  payload?: Record<string, unknown>,
): Promise<RelayChainResult> {
  try {
    const target = await resolveLoopbackTarget(host);
    if (!target.ok) return target;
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
      return { ok: false, reason: "unavailable" };
    }
    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const parsedErr = z
        .object({ error: z.object({ code: z.string() }) })
        .safeParse(errorBody);
      if (parsedErr.success) {
        return {
          ok: false,
          reason: mapTeamHubErrorCode(parsedErr.data.error.code),
        };
      }
      return { ok: false, reason: "unavailable" };
    }
    const normalized = normalizeTeamHubStatus(await response.json());
    if (normalized.ok) {
      await persistSidecarSnapshotMetadata(host, normalized.snapshot);
    }
    return normalized;
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function registerRelayChainIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  host: RelayChainHostControl,
): void {
  handle(RELAY_CHAIN_IPC.relayChainGet, () =>
    requestTeamHub(host, "GET", "/v0/local/relay-chain"),
  );

  handle(RELAY_CHAIN_IPC.relayChainAdd, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = addInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const urlCheck = validateRelayEndpointUrl(parsed.data.url);
    if (!urlCheck.ok || !urlCheck.normalized) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const normalizedPin =
      parsed.data.certPinSha256 !== undefined
        ? normalizeRelayCertPinSha256(parsed.data.certPinSha256)
        : "";
    if (normalizedPin === null) {
      return {
        ok: false,
        reason: "relay_pin_invalid",
      } satisfies RelayChainResult;
    }
    const authToken = parsed.data.authToken?.trim() ?? "";
    const relayId = parsed.data.id ?? `relay_${randomBytes(6).toString("hex")}`;
    if (authToken) {
      const target = await resolveLoopbackTarget(host);
      if (!target.ok) return target;
      const stored = await storeKeychainToken(host, relayId, authToken);
      if (!stored.ok) {
        return {
          ok: false,
          reason: "keychain_unavailable",
        } satisfies RelayChainResult;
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
      await removeKeychainToken(host, relayId);
    }
    return result;
  });

  handle(RELAY_CHAIN_IPC.relayChainRemove, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = removeInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const result = await requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
      action: "remove",
      id: parsed.data.id,
    });
    if (result.ok) {
      await removeKeychainToken(host, parsed.data.id);
    }
    return result;
  });

  handle(RELAY_CHAIN_IPC.relayChainSetEnabled, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = setEnabledInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
      action: "set_enabled",
      id: parsed.data.id,
      enabled: parsed.data.enabled,
    });
  });

  handle(RELAY_CHAIN_IPC.relayChainReorder, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = reorderInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
      action: "reorder",
      ids: parsed.data.ids,
    });
  });

  handle(RELAY_CHAIN_IPC.relayChainSetPolicy, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = setPolicyInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    return requestTeamHub(host, "PUT", "/v0/local/relay-chain", {
      action: "set_policy",
      policy: parsed.data.policy,
    });
  });

  handle(RELAY_CHAIN_IPC.relayChainUpdateEndpoint, async (rawInput) => {
    try {
      rejectForbiddenKeys(rawInput);
    } catch {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const parsed = updateEndpointInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const urlCheck = validateRelayEndpointUrl(parsed.data.url);
    if (!urlCheck.ok || !urlCheck.normalized) {
      return { ok: false, reason: "invalid" } satisfies RelayChainResult;
    }
    const normalizedPin =
      parsed.data.certPinSha256 !== undefined
        ? normalizeRelayCertPinSha256(parsed.data.certPinSha256)
        : "";
    if (normalizedPin === null) {
      return {
        ok: false,
        reason: "relay_pin_invalid",
      } satisfies RelayChainResult;
    }
    const authToken = parsed.data.authToken?.trim() ?? "";
    let previousToken: string | undefined;
    if (authToken) {
      const target = await resolveLoopbackTarget(host);
      if (!target.ok) return target;
      const stored = await storeKeychainToken(host, parsed.data.id, authToken);
      if (!stored.ok) {
        return {
          ok: false,
          reason: "keychain_unavailable",
        } satisfies RelayChainResult;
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
      if (previousToken !== undefined) {
        await storeKeychainToken(host, parsed.data.id, previousToken);
      } else {
        await removeKeychainToken(host, parsed.data.id);
      }
    }
    if (result.ok && parsed.data.clearAuthToken) {
      await removeKeychainToken(host, parsed.data.id);
    }
    return result;
  });

  handle(RELAY_CHAIN_IPC.relayChainProbe, () =>
    requestTeamHub(host, "POST", "/v0/local/relay-chain/probe"),
  );
}
