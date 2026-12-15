import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type {
  DesktopCredentialVaultApi,
  DesktopCredentialVaultBackend,
  DesktopCredentialVaultClearResult,
  DesktopCredentialVaultEntrySummary,
  DesktopCredentialVaultListFilter,
  DesktopCredentialVaultRevealedSecret,
  DesktopCredentialVaultSaveInput,
  DesktopCredentialVaultStatus,
  DesktopSecureFormSubmitRequest,
  DesktopSecureFormSubmitResult,
} from "../shared/credential-vault-api.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import type {
  DaemonControlHttpResult,
  DaemonControlRequester,
} from "./local-vaults.js";
import type { Logger } from "./log.js";

export const CREDENTIAL_VAULT_KEY_FILENAME = "credential-vault.key";
export const CREDENTIAL_VAULT_KEY_BYTES = 32;

const ENVELOPE_VERSION = 1;
const ENVELOPE_ENCODING = "electron-safe-storage-v1";
const MAX_ENVELOPE_FILE_BYTES = 64 * 1024;
const VAULT_REF_RE = /^vault_[a-z0-9][a-z0-9_-]{1,63}$/;

const keyEnvelopeSchema = z
  .object({
    version: z.literal(ENVELOPE_VERSION),
    encoding: z.literal(ENVELOPE_ENCODING),
    ciphertextBase64: z.string().min(1).max(MAX_ENVELOPE_FILE_BYTES),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

function hasSafeStorageMethods(
  backend: SafeStorageBackend | undefined,
): backend is SafeStorageBackend {
  return Boolean(
    backend &&
    typeof backend.isEncryptionAvailable === "function" &&
    typeof backend.encryptString === "function" &&
    typeof backend.decryptString === "function",
  );
}

async function writePrivateFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tmpPath, 0o600).catch(() => {});
    await fs.rename(tmpPath, filePath);
    await fs.chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export interface CredentialVaultKeyringOptions {
  readonly storageDir: string;
  readonly safeStorage?: SafeStorageBackend;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => Date;
  readonly log?: Logger;
}

export interface KeyringLoadResult {
  readonly ok: boolean;
  readonly key?: Buffer;
  readonly backend: DesktopCredentialVaultBackend;
  readonly degradedReason?: string;
}

/**
 * Manages the 32-byte AES-256-GCM Local Credential Vault master key sealed by
 * Electron safeStorage (OS Keychain / DPAPI / libsecret).
 *
 * Security invariants:
 * - Never writes plaintext key material to disk; rejects Linux `basic_text`
 *   fallback and verifies ciphertext does not contain plaintext.
 * - Never calls `safeStorage.isEncryptionAvailable()` passively on macOS
 *   during status checks (#1393).
 * - Callers MUST call `key.fill(0)` on returned Buffers in `finally`.
 */
export class CredentialVaultKeyring {
  readonly #storageDir: string;
  readonly #safeStorage: SafeStorageBackend | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => Date;
  readonly #log: Logger | undefined;
  #lastUnavailableReason: string | undefined;

  constructor(options: CredentialVaultKeyringOptions) {
    this.#storageDir = options.storageDir;
    this.#safeStorage = options.safeStorage;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log;
  }

  get keyPath(): string {
    return path.join(this.#storageDir, CREDENTIAL_VAULT_KEY_FILENAME);
  }

  async hasSealedKey(): Promise<boolean> {
    if (!this.#storageDir) return false;
    try {
      const stat = await fs.lstat(this.keyPath);
      return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
    } catch {
      return false;
    }
  }

  /**
   * Passive status check: inspects structural availability and disk presence
   * without calling `safeStorage.isEncryptionAvailable()` on macOS (#1393).
   */
  async passiveStatus(): Promise<{
    readonly safeStorageAvailable: boolean;
    readonly hasSealedKey: boolean;
    readonly degradedReason?: string;
  }> {
    const sealed = await this.hasSealedKey();
    const structural = this.#structuralUnavailableReason();
    if (structural) {
      return {
        safeStorageAvailable: false,
        hasSealedKey: sealed,
        degradedReason: structural,
      };
    }
    if (this.#platform === "darwin") {
      return {
        safeStorageAvailable: this.#lastUnavailableReason === undefined,
        hasSealedKey: sealed,
        ...(this.#lastUnavailableReason
          ? { degradedReason: this.#lastUnavailableReason }
          : {}),
      };
    }
    const probeReason = this.#probeUnavailableReason();
    return {
      safeStorageAvailable: probeReason === undefined,
      hasSealedKey: sealed,
      ...(probeReason ? { degradedReason: probeReason } : {}),
    };
  }

  /**
   * Explicitly loads the sealed master key or creates and seals a new 32-byte
   * key via Electron safeStorage on demand. Caller MUST `.fill(0)` the returned
   * Buffer in `finally`.
   */
  async loadOrCreateKey(): Promise<KeyringLoadResult> {
    const unavailable = this.#probeUnavailableReason();
    if (unavailable) {
      return {
        ok: false,
        backend: "unavailable",
        degradedReason: unavailable,
      };
    }

    const existing = await this.#tryDecryptExisting();
    if (existing.found) {
      if (!existing.key) {
        return {
          ok: false,
          backend: "unavailable",
          degradedReason:
            existing.error ??
            "Failed to decrypt Local Credential Vault master key from OS Keychain.",
        };
      }
      return { ok: true, key: existing.key, backend: "safe_storage" };
    }

    const freshKey = randomBytes(CREDENTIAL_VAULT_KEY_BYTES);
    const keyBase64 = freshKey.toString("base64");
    try {
      const ciphertext = Buffer.from(
        this.#safeStorage!.encryptString(keyBase64),
      );
      if (
        ciphertext.length === 0 ||
        ciphertext.includes(Buffer.from(keyBase64, "utf8")) ||
        ciphertext.includes(freshKey)
      ) {
        freshKey.fill(0);
        return {
          ok: false,
          backend: "unavailable",
          degradedReason:
            "OS keychain backend returned unencrypted output; refusing to persist vault key.",
        };
      }
      const envelope = {
        version: ENVELOPE_VERSION,
        encoding: ENVELOPE_ENCODING,
        ciphertextBase64: ciphertext.toString("base64"),
        updatedAt: this.#now().toISOString(),
      };
      await writePrivateFileAtomic(
        this.keyPath,
        `${JSON.stringify(envelope)}\n`,
      );
      return { ok: true, key: freshKey, backend: "safe_storage" };
    } catch (err) {
      freshKey.fill(0);
      this.#log?.warn("credential_vault.key_seal_failed", {
        error: err instanceof Error ? err.message : "unknown",
      });
      return {
        ok: false,
        backend: "unavailable",
        degradedReason:
          "OS keychain refused to seal the Local Credential Vault master key.",
      };
    }
  }

  async clearKey(): Promise<void> {
    if (!this.#storageDir) return;
    await fs.rm(this.keyPath, { force: true }).catch(() => {});
  }

  #structuralUnavailableReason(): string | undefined {
    if (!this.#storageDir) {
      return "Desktop user data directory is unavailable.";
    }
    if (!hasSafeStorageMethods(this.#safeStorage)) {
      return "OS keychain encryption (safeStorage) is unavailable; refusing to persist plaintext keys.";
    }
    return undefined;
  }

  #probeUnavailableReason(): string | undefined {
    const structural = this.#structuralUnavailableReason();
    if (structural) return structural;
    try {
      if (!this.#safeStorage!.isEncryptionAvailable()) {
        const reason =
          "OS keychain encryption (safeStorage) is unavailable on this session.";
        this.#lastUnavailableReason = reason;
        return reason;
      }
      if (typeof this.#safeStorage!.getSelectedStorageBackend === "function") {
        const backend = this.#safeStorage!.getSelectedStorageBackend();
        if (backend === "basic_text") {
          const reason =
            "OS keyring backend fell back to basic_text; refusing to persist vault key without OS keyring encryption.";
          this.#lastUnavailableReason = reason;
          return reason;
        }
      }
    } catch {
      const reason =
        "OS keychain availability check failed; refusing to persist vault key.";
      this.#lastUnavailableReason = reason;
      return reason;
    }
    this.#lastUnavailableReason = undefined;
    return undefined;
  }

  async #tryDecryptExisting(): Promise<{
    readonly found: boolean;
    readonly key?: Buffer;
    readonly error?: string;
  }> {
    let raw: string;
    try {
      const stat = await fs.lstat(this.keyPath);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > MAX_ENVELOPE_FILE_BYTES
      ) {
        return {
          found: true,
          error: "Local Credential Vault key file is invalid or oversized.",
        };
      }
      raw = await fs.readFile(this.keyPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { found: false };
      }
      return {
        found: true,
        error: "Unable to read Local Credential Vault key file.",
      };
    }

    let parsed: z.infer<typeof keyEnvelopeSchema>;
    try {
      parsed = keyEnvelopeSchema.parse(JSON.parse(raw));
    } catch {
      return {
        found: true,
        error: "Local Credential Vault key envelope is corrupt.",
      };
    }

    try {
      const ciphertext = Buffer.from(parsed.ciphertextBase64, "base64");
      const decryptedBase64 = this.#safeStorage!.decryptString(ciphertext);
      const key = Buffer.from(decryptedBase64.trim(), "base64");
      if (
        key.byteLength !== CREDENTIAL_VAULT_KEY_BYTES ||
        key.every((b) => b === 0)
      ) {
        key.fill(0);
        return {
          found: true,
          error: "Decrypted Local Credential Vault master key is invalid.",
        };
      }
      return { found: true, key };
    } catch {
      return {
        found: true,
        error:
          "OS Keychain could not decrypt the Local Credential Vault master key.",
      };
    }
  }
}

function isVaultLockedResponse(res: DaemonControlHttpResult): boolean {
  if (res.status !== 423) return false;
  const doc = res.body as { error?: { code?: unknown } } | null;
  return doc?.error?.code === undefined || doc.error.code === "VAULT_LOCKED";
}

function extractError(res: DaemonControlHttpResult): string {
  const doc = res.body as {
    error?: { code?: unknown; message?: unknown };
    message?: unknown;
  } | null;
  if (typeof doc?.error?.message === "string" && doc.error.message.trim()) {
    return doc.error.message.trim();
  }
  if (typeof doc?.message === "string" && doc.message.trim()) {
    return doc.message.trim();
  }
  return `Local Credential Vault request failed (HTTP ${String(res.status)})`;
}

export interface CredentialVaultBridgeOptions {
  readonly keyring: CredentialVaultKeyring;
  readonly requestDaemon: DaemonControlRequester;
  readonly log?: Logger;
}

/**
 * Main-process bridge connecting Electron safeStorage + owner-only local-daemon
 * control socket for Local Fill-Not-Reveal Vault management and zero-plaintext
 * Inline Secure Form submission.
 */
export class CredentialVaultBridge implements DesktopCredentialVaultApi {
  readonly #keyring: CredentialVaultKeyring;
  readonly #requestDaemon: DaemonControlRequester;
  readonly #log: Logger | undefined;
  #daemonUnlocked = false;

  constructor(options: CredentialVaultBridgeOptions) {
    this.#keyring = options.keyring;
    this.#requestDaemon = options.requestDaemon;
    this.#log = options.log;
  }

  async status(): Promise<DesktopCredentialVaultStatus> {
    const passive = await this.#keyring.passiveStatus();
    try {
      const res = await this.#requestDaemon("GET", "/credential-vault/status");
      if (res.status < 200 || res.status >= 300) {
        return {
          available: false,
          storageBackend: passive.safeStorageAvailable
            ? "safe_storage"
            : "unavailable",
          locked: passive.hasSealedKey,
          entryCount: 0,
          degradedReason: extractError(res),
        };
      }
      const body = (res.body ?? {}) as {
        available?: boolean;
        storage_backend?: DesktopCredentialVaultBackend;
        locked?: boolean;
        entry_count?: number;
        degraded_reason?: string;
      };
      if (!passive.safeStorageAvailable) {
        return {
          available: false,
          storageBackend: "unavailable",
          locked: passive.hasSealedKey,
          entryCount:
            typeof body.entry_count === "number" &&
            Number.isFinite(body.entry_count)
              ? body.entry_count
              : 0,
          ...(passive.degradedReason || body.degraded_reason
            ? { degradedReason: passive.degradedReason ?? body.degraded_reason }
            : {}),
        };
      }
      const storageBackend: DesktopCredentialVaultBackend =
        body.storage_backend &&
        body.storage_backend !== "unavailable" &&
        body.storage_backend !== "privatefs"
          ? body.storage_backend
          : "safe_storage";
      return {
        available: true,
        storageBackend,
        locked: Boolean(body.locked),
        entryCount:
          typeof body.entry_count === "number" &&
          Number.isFinite(body.entry_count)
            ? body.entry_count
            : 0,
        ...(body.degraded_reason || passive.degradedReason
          ? { degradedReason: body.degraded_reason ?? passive.degradedReason }
          : {}),
      };
    } catch {
      return {
        available: false,
        storageBackend: passive.safeStorageAvailable
          ? "safe_storage"
          : "unavailable",
        locked: passive.hasSealedKey,
        entryCount: 0,
        degradedReason:
          passive.degradedReason ??
          "Local Computer Daemon is unavailable; start the local service to use the Local Secure Vault.",
      };
    }
  }

  async list(
    filter: DesktopCredentialVaultListFilter = {},
  ): Promise<readonly DesktopCredentialVaultEntrySummary[]> {
    const query = new URLSearchParams();
    if (filter.domain?.trim()) query.set("domain", filter.domain.trim());
    if (filter.kind) query.set("kind", filter.kind);
    if (filter.tag?.trim()) query.set("tag", filter.tag.trim());
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const res = await this.#requestDaemon(
      "GET",
      `/credential-vault/entries${suffix}`,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    const items = (
      res.body as { items?: DesktopCredentialVaultEntrySummary[] } | null
    )?.items;
    return Array.isArray(items) ? items : [];
  }

  async save(
    input: DesktopCredentialVaultSaveInput,
  ): Promise<DesktopCredentialVaultEntrySummary> {
    const res = await this.#requestUnlockedDaemon(
      "POST",
      "/credential-vault/entries",
      input,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    return res.body as DesktopCredentialVaultEntrySummary;
  }

  async reveal(
    vaultRef: string,
  ): Promise<DesktopCredentialVaultRevealedSecret> {
    const norm = vaultRef.trim().toLowerCase();
    if (!VAULT_REF_RE.test(norm)) {
      throw new Error("Invalid vault_ref");
    }
    const res = await this.#requestUnlockedDaemon(
      "POST",
      "/credential-vault/entries/reveal",
      { vault_ref: norm },
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    return res.body as DesktopCredentialVaultRevealedSecret;
  }

  async delete(vaultRef: string): Promise<{ readonly ok: boolean }> {
    const norm = vaultRef.trim().toLowerCase();
    if (!VAULT_REF_RE.test(norm)) {
      throw new Error("Invalid vault_ref");
    }
    const res = await this.#requestUnlockedDaemon(
      "POST",
      "/credential-vault/entries/delete",
      { vault_ref: norm },
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    return { ok: true };
  }

  async clearAll(): Promise<DesktopCredentialVaultClearResult> {
    const res = await this.#requestDaemon(
      "POST",
      "/credential-vault/clear",
      {},
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    await this.#keyring.clearKey();
    this.#daemonUnlocked = false;
    const body = res.body as { removed_count?: unknown } | null;
    return {
      ok: true,
      removedCount:
        typeof body?.removed_count === "number" ? body.removed_count : 0,
    };
  }

  async submitSecureForm(
    request: DesktopSecureFormSubmitRequest,
  ): Promise<DesktopSecureFormSubmitResult> {
    const needsVault = Boolean(
      request.save_to_vault || request.existing_vault_ref,
    );
    const res = needsVault
      ? await this.#requestUnlockedDaemon(
          "POST",
          "/credential-vault/secure-fill",
          request,
        )
      : await this.#requestDaemon(
          "POST",
          "/credential-vault/secure-fill",
          request,
        );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractError(res));
    }
    const body = res.body as {
      status?: unknown;
      saved_vault_ref?: unknown;
      reason?: unknown;
    } | null;
    const status = body?.status === "filled" ? "filled" : "page_changed_retry";
    return {
      status,
      ...(typeof body?.saved_vault_ref === "string" && body.saved_vault_ref
        ? { saved_vault_ref: body.saved_vault_ref }
        : {}),
      ...(typeof body?.reason === "string" && body.reason
        ? { reason: body.reason }
        : {}),
    };
  }

  async #requestUnlockedDaemon(
    method: "GET" | "POST",
    reqPath: string,
    body?: unknown,
  ): Promise<DaemonControlHttpResult> {
    await this.#ensureUnlocked();
    const res = await this.#requestDaemon(method, reqPath, body);
    if (!isVaultLockedResponse(res)) {
      return res;
    }
    // Local daemon may have restarted and wiped its volatile master key;
    // invalidate cached unlock state, re-push key once, and retry.
    this.#daemonUnlocked = false;
    await this.#ensureUnlocked();
    return this.#requestDaemon(method, reqPath, body);
  }

  async #ensureUnlocked(): Promise<void> {
    if (this.#daemonUnlocked) {
      return;
    }
    const loaded = await this.#keyring.loadOrCreateKey();
    if (!loaded.ok || !loaded.key) {
      // Never fall back to a daemon privatefs key when OS Keychain / Electron
      // safeStorage refuses (e.g. Linux basic_text). Fail closed immediately.
      throw new Error(
        loaded.degradedReason ??
          "OS Keychain / Electron safeStorage is unavailable.",
      );
    }
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/credential-vault/unlock",
        {
          master_key_base64: loaded.key.toString("base64"),
          backend: loaded.backend,
        },
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(extractError(res));
      }
      this.#daemonUnlocked = true;
      this.#log?.info("credential_vault.unlocked", { backend: loaded.backend });
    } finally {
      loaded.key.fill(0);
    }
  }
}
