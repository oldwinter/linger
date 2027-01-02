import * as fsp from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { RelayChainSnapshot } from "../shared/relay-chain-lingerx.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import {
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
  writeFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { hasControlChars } from "./navigation.js";

export const RELAY_CHAIN_SIDECAR_FILENAME = "relay-chain-config.json";
export const RELAY_CHAIN_SECRETS_FILENAME = "relay-chain-secrets.enc";
export const RELAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const SECRET_ENVELOPE_VERSION = 1;
const SECRET_ENVELOPE_ENCODING = "electron-safe-storage-v1";
const MAX_AUTH_TOKEN_CHARS = 2048;
const MAX_SECRETS_FILE_BYTES = 128 * 1024;

const secretEnvelopeSchema = z
  .object({
    version: z.literal(SECRET_ENVELOPE_VERSION),
    encoding: z.literal(SECRET_ENVELOPE_ENCODING),
    ciphertextBase64: z.string().min(1).max(65536),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export interface RelayChainSecretHost {
  readonly storageDir?: () => string | undefined;
  readonly getSafeStorage?: () => SafeStorageBackend | undefined;
}

export interface EncryptedSecretMap {
  [relayId: string]: string;
}

export type KeychainReadResult =
  | {
      readonly ok: true;
      readonly found: boolean;
      readonly secrets: EncryptedSecretMap;
    }
  | { readonly ok: false; readonly reason: "keychain_unavailable" };

export type KeychainStoreResult =
  | { readonly ok: true; readonly previous?: string }
  | { readonly ok: false; readonly reason: "keychain_unavailable" };

const keychainMutexByDir = new Map<string, Promise<void>>();
const sidecarMutexByDir = new Map<string, Promise<void>>();

function runSerializedByDir<T>(
  queues: Map<string, Promise<void>>,
  storageDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(storageDir.trim());
  const prev = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  queues.set(key, tail);

  return (async () => {
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    }
  })();
}

export function withKeychainMutex<T>(
  storageDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  return runSerializedByDir(keychainMutexByDir, storageDir, fn);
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
  try {
    if (!backend.isEncryptionAvailable()) {
      return false;
    }
    if (typeof backend.getSelectedStorageBackend === "function") {
      if (backend.getSelectedStorageBackend() === "basic_text") {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function nearestExistingAncestorIsRegularDir(
  resolvedDir: string,
): Promise<boolean> {
  let cur = path.dirname(resolvedDir);
  while (cur && cur !== path.dirname(cur)) {
    try {
      const st = await fsp.lstat(cur);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return false;
      }
      cur = path.dirname(cur);
    }
  }
  return true;
}

async function openOrCreatePinnedStorageDir(
  storageDir: string,
  createIfMissing: boolean,
): Promise<
  | { readonly kind: "ok"; readonly dir: PinnedConfinedDirectory }
  | { readonly kind: "missing" | "rejected" }
> {
  const trimmed = storageDir.trim();
  if (!trimmed) return { kind: "rejected" };
  const resolved = path.resolve(trimmed);

  let st: Awaited<ReturnType<typeof fsp.lstat>> | null = null;
  try {
    st = await fsp.lstat(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { kind: "rejected" };
    }
  }

  if (!st) {
    if (!createIfMissing) return { kind: "missing" };
    if (!(await nearestExistingAncestorIsRegularDir(resolved))) {
      return { kind: "rejected" };
    }
    try {
      await fsp.mkdir(resolved, { recursive: true, mode: 0o700 });
    } catch {
      return { kind: "rejected" };
    }
  } else if (st.isSymbolicLink() || !st.isDirectory()) {
    return { kind: "rejected" };
  }

  const pinned = await openPinnedConfinedDirectory(resolved, resolved, {
    allowSameDir: true,
  }).catch(() => null);
  if (!pinned) return { kind: "rejected" };
  return { kind: "ok", dir: pinned };
}

async function readConfinedSecretFile(
  dir: PinnedConfinedDirectory,
  backend: SafeStorageBackend | undefined,
): Promise<KeychainReadResult> {
  const opened = await openRegularFileInPinnedDir(
    dir,
    RELAY_CHAIN_SECRETS_FILENAME,
    MAX_SECRETS_FILE_BYTES,
  );
  if (!opened.ok) {
    if (opened.reason === "not_found") {
      return { ok: true, found: false, secrets: {} };
    }
    return { ok: false, reason: "keychain_unavailable" };
  }

  let rawText: string;
  try {
    if (!isUsableSafeStorage(backend)) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    const buf = await opened.handle.readFile();
    if (buf.byteLength > MAX_SECRETS_FILE_BYTES) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    rawText = buf.toString("utf8");
  } catch {
    return { ok: false, reason: "keychain_unavailable" };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }

  try {
    const parsed = secretEnvelopeSchema.safeParse(JSON.parse(rawText));
    if (!parsed.success) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    const ciphertext = Buffer.from(parsed.data.ciphertextBase64, "base64");
    const plaintext = backend.decryptString(ciphertext);
    const decoded = JSON.parse(plaintext) as unknown;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return { ok: false, reason: "keychain_unavailable" };
    }
    const out: EncryptedSecretMap = {};
    for (const [k, v] of Object.entries(decoded as Record<string, unknown>)) {
      if (
        RELAY_ID_RE.test(k) &&
        typeof v === "string" &&
        v.length > 0 &&
        v.length <= MAX_AUTH_TOKEN_CHARS &&
        !hasControlChars(v)
      ) {
        out[k] = v;
      }
    }
    return { ok: true, found: true, secrets: out };
  } catch {
    return { ok: false, reason: "keychain_unavailable" };
  }
}

async function writeConfinedSecretMap(
  dir: PinnedConfinedDirectory,
  backend: SafeStorageBackend,
  secrets: EncryptedSecretMap,
  sensitiveSample?: string,
): Promise<boolean> {
  try {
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
    await writeFileAtomicInPinnedDir(
      dir,
      RELAY_CHAIN_SECRETS_FILENAME,
      JSON.stringify(envelope, null, 2),
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

export async function readAllKeychainTokensConfined(
  host: RelayChainSecretHost,
): Promise<KeychainReadResult> {
  const dir = host.storageDir?.();
  if (!dir) return { ok: true, found: false, secrets: {} };
  return withKeychainMutex(dir, async () => {
    const openedDir = await openOrCreatePinnedStorageDir(dir, false);
    if (openedDir.kind === "missing") {
      return { ok: true, found: false, secrets: {} };
    }
    if (openedDir.kind !== "ok") {
      return { ok: false, reason: "keychain_unavailable" };
    }
    try {
      return await readConfinedSecretFile(
        openedDir.dir,
        host.getSafeStorage?.(),
      );
    } finally {
      await openedDir.dir.close();
    }
  });
}

export async function storeKeychainTokenConfined(
  host: RelayChainSecretHost,
  relayId: string,
  token: string,
): Promise<KeychainStoreResult> {
  const dir = host.storageDir?.();
  if (!dir) return { ok: false, reason: "keychain_unavailable" };
  const backend = host.getSafeStorage?.();
  if (!isUsableSafeStorage(backend)) {
    return { ok: false, reason: "keychain_unavailable" };
  }
  return withKeychainMutex(dir, async () => {
    const openedDir = await openOrCreatePinnedStorageDir(dir, true);
    if (openedDir.kind !== "ok") {
      return { ok: false, reason: "keychain_unavailable" };
    }
    try {
      const existing = await readConfinedSecretFile(openedDir.dir, backend);
      if (!existing.ok) return existing;
      const previous = existing.secrets[relayId];
      const nextSecrets: EncryptedSecretMap = {
        ...existing.secrets,
        [relayId]: token,
      };
      const wrote = await writeConfinedSecretMap(
        openedDir.dir,
        backend,
        nextSecrets,
        token,
      );
      if (!wrote) {
        return { ok: false, reason: "keychain_unavailable" };
      }
      return { ok: true, ...(previous !== undefined ? { previous } : {}) };
    } finally {
      await openedDir.dir.close();
    }
  });
}

export async function removeKeychainTokenConfined(
  host: RelayChainSecretHost,
  relayId: string,
): Promise<void> {
  const dir = host.storageDir?.();
  if (!dir) return;
  const backend = host.getSafeStorage?.();
  if (!isUsableSafeStorage(backend)) return;
  await withKeychainMutex(dir, async () => {
    const openedDir = await openOrCreatePinnedStorageDir(dir, false);
    if (openedDir.kind !== "ok") return;
    try {
      const existing = await readConfinedSecretFile(openedDir.dir, backend);
      if (!existing.ok || !(relayId in existing.secrets)) return;
      const nextSecrets: EncryptedSecretMap = { ...existing.secrets };
      delete nextSecrets[relayId];
      await writeConfinedSecretMap(openedDir.dir, backend, nextSecrets);
    } finally {
      await openedDir.dir.close();
    }
  }).catch(() => undefined);
}

export async function rollbackKeychainTokenConfined(
  host: RelayChainSecretHost,
  relayId: string,
  writtenToken: string,
  previousToken?: string,
): Promise<void> {
  const dir = host.storageDir?.();
  if (!dir) return;
  const backend = host.getSafeStorage?.();
  if (!isUsableSafeStorage(backend)) return;
  await withKeychainMutex(dir, async () => {
    const openedDir = await openOrCreatePinnedStorageDir(dir, false);
    if (openedDir.kind !== "ok") return;
    try {
      const existing = await readConfinedSecretFile(openedDir.dir, backend);
      if (!existing.ok || existing.secrets[relayId] !== writtenToken) return;
      const nextSecrets: EncryptedSecretMap = { ...existing.secrets };
      if (previousToken !== undefined) {
        nextSecrets[relayId] = previousToken;
      } else {
        delete nextSecrets[relayId];
      }
      await writeConfinedSecretMap(
        openedDir.dir,
        backend,
        nextSecrets,
        previousToken,
      );
    } finally {
      await openedDir.dir.close();
    }
  }).catch(() => undefined);
}

export async function persistSidecarSnapshotMetadataConfined(
  host: RelayChainSecretHost,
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
  await runSerializedByDir(sidecarMutexByDir, dir, async () => {
    const openedDir = await openOrCreatePinnedStorageDir(dir, true);
    if (openedDir.kind !== "ok") return;
    try {
      await writeFileAtomicInPinnedDir(
        openedDir.dir,
        RELAY_CHAIN_SIDECAR_FILENAME,
        JSON.stringify(metadata, null, 2),
        { mode: 0o600 },
      );
    } finally {
      await openedDir.dir.close();
    }
  }).catch(() => undefined);
}
