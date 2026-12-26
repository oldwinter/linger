import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type {
  BaseWindow,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import { z } from "zod";

import {
  IPC,
  type DesktopCompanionClearVaultKeyResult,
  type DesktopCompanionLoadVaultKeyResult,
  type DesktopCompanionRecoveryKitRequest,
  type DesktopCompanionSaveRecoveryKitResult,
  type DesktopCompanionSettings,
  type DesktopCompanionStoreVaultKeyRequest,
  type DesktopCompanionStoreVaultKeyResult,
} from "../shared/api.js";
import {
  MAX_MANUAL_VIRTUAL_NET_HOSTS,
  parseManualVirtualNetHosts,
  validateManualVirtualNetHosts,
} from "./companion/network.js";
import { type DesktopConfig, isValidCompanionEndpointUrl } from "./config.js";
import {
  rejectForbiddenKeys,
  sanitizeErrorForRenderer,
} from "./desktop-ipc-sanitizers.js";
import type { Logger } from "./log.js";
import type { ModuleContext } from "./modules.js";
import { hasControlChars } from "./navigation.js";
import { recordCompanionActivity } from "./network-activity.js";

export const COMPANION_VMK_BYTES = 32;
export const COMPANION_VAULT_KEY_FILENAME = "companion-vault.key";
export const COMPANION_ENTITLEMENT_FILENAME = "companion-entitlement.jwt";
export const COMPANION_RECOVERY_KIT_FILENAME = "companion-recovery.txt";
export const COMPANION_RECOVERY_WORD_COUNT = 24;
export const MAX_OFFLINE_ENTITLEMENT_CHARS = 16 * 1024;

const ENVELOPE_VERSION = 1;
const ENVELOPE_ENCODING = "electron-safe-storage-v1";
const MAX_ENVELOPE_FILE_BYTES = 64 * 1024;
const VAULT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RECOVERY_WORD_RE = /^[A-Za-z]{2,16}$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

/**
 * Thin read-only adapter for Air-Gapped Mode state owned by the dedicated
 * air-gap feature so Companion never duplicates the `airGapped` config switch.
 */
export interface CompanionAirGapAdapter {
  isAirGapped(): boolean;
}

export function createConfigAirGapAdapter(
  readConfig: () => Readonly<Record<string, unknown>>,
): CompanionAirGapAdapter {
  return {
    isAirGapped(): boolean {
      const cfg = readConfig();
      if (cfg.airGapped === true || cfg.airGapMode === true) return true;
      for (const key of ["airGap", "airGappedMode", "privacy"] as const) {
        const nested = cfg[key];
        if (nested && typeof nested === "object") {
          const rec = nested as Record<string, unknown>;
          if (rec.enabled === true || rec.airGapped === true) return true;
        }
      }
      return false;
    },
  };
}

export interface CompanionVaultKeyCacheStatus {
  readonly encryptionAvailable: boolean;
  readonly hasCachedVaultKey: boolean;
  readonly hasCachedEntitlement: boolean;
  readonly vaultId?: string;
  readonly updatedAt?: string;
  readonly degradedReason?: string;
}

export interface CompanionVaultKeysHost {
  hasCachedVaultKey(): Promise<boolean>;
  getStatus(): Promise<CompanionVaultKeyCacheStatus>;
  storeVaultKey(
    request: DesktopCompanionStoreVaultKeyRequest,
  ): Promise<DesktopCompanionStoreVaultKeyResult>;
  loadVaultKey(): Promise<DesktopCompanionLoadVaultKeyResult>;
  clearVaultKey(): Promise<DesktopCompanionClearVaultKeyResult>;
  saveRecoveryKit(
    request: DesktopCompanionRecoveryKitRequest,
  ): Promise<DesktopCompanionSaveRecoveryKitResult>;
}

export interface CompanionVaultKeyStoreOptions {
  readonly storageDir: string;
  readonly downloadsDir: string;
  readonly safeStorage?: SafeStorageBackend;
  readonly showSaveDialog?: (
    options: SaveDialogOptions,
  ) => Promise<SaveDialogReturnValue>;
  readonly log?: Logger;
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
}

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

interface EncryptedEnvelope {
  readonly version: typeof ENVELOPE_VERSION;
  readonly encoding: typeof ENVELOPE_ENCODING;
  readonly ciphertextBase64: string;
  readonly vaultId?: string;
  readonly updatedAt: string;
}

const encryptedEnvelopeSchema = z
  .object({
    version: z.literal(ENVELOPE_VERSION),
    encoding: z.literal(ENVELOPE_ENCODING),
    ciphertextBase64: z.string().min(1).max(MAX_ENVELOPE_FILE_BYTES),
    vaultId: z.string().regex(VAULT_ID_RE).optional(),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

function decodeCanonicalBase64(input: string): Buffer | null {
  if (!input || !BASE64_CHARS_RE.test(input)) return null;
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const unpadded = normalized.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "=");
  const decoded = Buffer.from(padded, "base64");
  if (decoded.toString("base64").replace(/=+$/, "") !== unpadded) return null;
  return decoded;
}

type DecodedVmkResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly code: "INVALID_REQUEST" | "INVALID_KEY_LENGTH";
      readonly message: string;
    };

function decodeVaultMasterKey(input: Uint8Array | string): DecodedVmkResult {
  let bytes: Buffer;
  if (input instanceof Uint8Array) {
    if (input.byteLength !== COMPANION_VMK_BYTES) {
      return {
        ok: false,
        code: "INVALID_KEY_LENGTH",
        message: `Vault Master Key must be exactly ${COMPANION_VMK_BYTES} bytes.`,
      };
    }
    bytes = Buffer.allocUnsafe(COMPANION_VMK_BYTES);
    bytes.set(
      new Uint8Array(input.buffer, input.byteOffset, input.byteLength),
      0,
    );
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed || hasControlChars(trimmed)) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Vault Master Key must be a valid 32-byte key.",
      };
    }
    if (HEX_64_RE.test(trimmed)) {
      bytes = Buffer.from(trimmed, "hex");
    } else {
      const decoded = decodeCanonicalBase64(trimmed);
      if (!decoded) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message:
            "Vault Master Key must be 32 raw bytes, canonical base64, or 64-character hex.",
        };
      }
      if (decoded.byteLength !== COMPANION_VMK_BYTES) {
        decoded.fill(0);
        return {
          ok: false,
          code: "INVALID_KEY_LENGTH",
          message: `Vault Master Key must be exactly ${COMPANION_VMK_BYTES} bytes.`,
        };
      }
      bytes = decoded;
    }
  } else {
    return {
      ok: false,
      code: "INVALID_REQUEST",
      message: "Vault Master Key must be a Uint8Array or encoded string.",
    };
  }

  if (bytes.every((byte) => byte === 0)) {
    bytes.fill(0);
    return {
      ok: false,
      code: "INVALID_REQUEST",
      message: "Vault Master Key must not be all zeros.",
    };
  }
  return { ok: true, bytes };
}

function normalizeRecoveryPhrase(
  raw: readonly string[] | string,
): string[] | null {
  let tokens: string[];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || hasControlChars(trimmed.replace(/[\r\n\t]/g, " "))) {
      return null;
    }
    tokens = trimmed.split(/\s+/u).filter(Boolean);
  } else if (Array.isArray(raw)) {
    tokens = [];
    for (const item of raw) {
      if (typeof item !== "string") return null;
      const word = item.trim();
      if (!word) return null;
      tokens.push(word);
    }
  } else {
    return null;
  }

  if (tokens.length !== COMPANION_RECOVERY_WORD_COUNT) return null;
  const words: string[] = [];
  for (const token of tokens) {
    if (!RECOVERY_WORD_RE.test(token)) return null;
    words.push(token.toLowerCase());
  }
  return words;
}

export function formatRecoveryKitText(params: {
  readonly words: readonly string[];
  readonly vaultId: string;
  readonly createdAt: string;
  readonly companionEndpoint?: string;
  readonly accountLabel?: string;
}): string {
  const rows: string[] = [];
  for (let row = 0; row < 6; row += 1) {
    const cells: string[] = [];
    for (let col = 0; col < 4; col += 1) {
      const index = row * 4 + col;
      const word = params.words[index] ?? "";
      const num = String(index + 1).padStart(2, "0");
      cells.push(`${num}. ${word.padEnd(14, " ")}`);
    }
    rows.push(`  ${cells.join("  ").trimEnd()}`);
  }

  const lines = [
    "======================================================================",
    "LINGERX COMPANION — VAULT RECOVERY KIT",
    "======================================================================",
    "",
    "KEEP THIS FILE PRIVATE AND OFFLINE.",
    "Anyone with these 24 words can derive your Vault Master Key and decrypt",
    "your Companion backups. Never email this file, upload it to chat, or",
    "attach it to diagnostics or support tickets.",
    "",
    `Vault ID:           ${params.vaultId}`,
    `Created At (UTC):   ${params.createdAt}`,
    ...(params.companionEndpoint
      ? [`Companion Endpoint: ${params.companionEndpoint}`]
      : []),
    ...(params.accountLabel
      ? [`Account:            ${params.accountLabel}`]
      : []),
    "",
    "----------------------------------------------------------------------",
    "24-WORD RECOVERY PHRASE (ORDER MATTERS)",
    "----------------------------------------------------------------------",
    ...rows,
    "",
    "----------------------------------------------------------------------",
    "OFFLINE RECOVERY INSTRUCTIONS",
    "----------------------------------------------------------------------",
    "1. Install LingerX Desktop (or LingerX Mobile App) on your target device.",
    "2. Open Settings -> Companion Sync -> Restore Existing Companion Vault.",
    "3. Confirm the Vault ID above matches the vault you intend to restore.",
    "4. Enter all 24 recovery words in exact numbered order (01 through 24).",
    "5. Wait for local key derivation to verify decryption before re-enabling",
    "   background sync, then return this Recovery Kit to offline storage.",
    "",
  ];
  return lines.join("\n");
}

function ciphertextContainsPlaintext(
  encrypted: Buffer,
  secrets: readonly (Buffer | string)[],
): boolean {
  for (const secret of secrets) {
    const needle = Buffer.isBuffer(secret)
      ? secret
      : Buffer.from(secret, "utf8");
    if (needle.byteLength > 0 && encrypted.includes(needle)) {
      return true;
    }
  }
  return false;
}

async function ensurePrivateDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Companion key directory is not a regular directory.");
  }
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700);
  }
}

async function assertTargetSafeToWrite(targetPath: string): Promise<void> {
  const existing = await fs.lstat(targetPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Refusing to overwrite symlink or non-regular file.");
  }
}

async function writePrivateFileAtomic(
  targetPath: string,
  content: string,
  options: { readonly ensureDirMode700?: boolean } = {},
): Promise<number> {
  const parentDir = path.dirname(targetPath);
  if (options.ensureDirMode700) {
    await ensurePrivateDirectory(parentDir);
  } else {
    await fs.mkdir(parentDir, { recursive: true });
  }
  await assertTargetSafeToWrite(targetPath);

  const base = path.basename(targetPath);
  const tempPath = path.join(
    parentDir,
    `.${base}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const payload = Buffer.from(content, "utf8");
  try {
    await fs.writeFile(tempPath, payload, { mode: 0o600 });
    if (process.platform !== "win32") {
      await fs.chmod(tempPath, 0o600);
    }
    await assertTargetSafeToWrite(targetPath);
    await fs.rename(tempPath, targetPath);
    if (process.platform !== "win32") {
      await fs.chmod(targetPath, 0o600);
    }
    return payload.byteLength;
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readEnvelopeFile(
  filePath: string,
): Promise<EncryptedEnvelope | null> {
  let info;
  try {
    info = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
  if (
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.size === 0 ||
    info.size > MAX_ENVELOPE_FILE_BYTES
  ) {
    throw new Error("Stored Companion key envelope is invalid.");
  }
  const raw = await fs.readFile(filePath, "utf8");
  const parsedJson: unknown = JSON.parse(raw);
  const parsed = encryptedEnvelopeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error("Stored Companion key envelope schema is invalid.");
  }
  const cipherCheck = decodeCanonicalBase64(parsed.data.ciphertextBase64);
  if (!cipherCheck || cipherCheck.byteLength === 0) {
    throw new Error("Stored Companion key ciphertext is malformed.");
  }
  return parsed.data;
}

async function secureDeleteFile(filePath: string): Promise<boolean> {
  let info;
  try {
    info = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
  if (!info.isSymbolicLink() && info.isFile() && info.size > 0) {
    const overwriteLen = Math.min(info.size, MAX_ENVELOPE_FILE_BYTES);
    await fs
      .writeFile(filePath, Buffer.alloc(overwriteLen, 0), { mode: 0o600 })
      .catch(() => undefined);
  }
  await fs.rm(filePath, { force: true });
  return true;
}

export class CompanionVaultKeyStore implements CompanionVaultKeysHost {
  readonly #storageDir: string;
  readonly #downloadsDir: string;
  readonly #safeStorage: SafeStorageBackend | undefined;
  readonly #showSaveDialog:
    | ((options: SaveDialogOptions) => Promise<SaveDialogReturnValue>)
    | undefined;
  readonly #log: Logger | undefined;
  readonly #now: () => Date;
  readonly #platform: NodeJS.Platform;
  #lastExplicitUnavailableReason: string | undefined;

  constructor(options: CompanionVaultKeyStoreOptions) {
    this.#storageDir = options.storageDir;
    this.#downloadsDir = options.downloadsDir;
    this.#safeStorage = options.safeStorage;
    this.#showSaveDialog = options.showSaveDialog;
    this.#log = options.log;
    this.#now = options.now ?? (() => new Date());
    this.#platform = options.platform ?? process.platform;
  }

  get vaultKeyPath(): string {
    return path.join(this.#storageDir, COMPANION_VAULT_KEY_FILENAME);
  }

  get entitlementPath(): string {
    return path.join(this.#storageDir, COMPANION_ENTITLEMENT_FILENAME);
  }

  #structuralUnavailableReason(): string | undefined {
    if (!this.#storageDir) {
      return "Desktop user data directory is unavailable; Vault Master Key caching is disabled.";
    }
    if (!hasSafeStorageMethods(this.#safeStorage)) {
      return "OS keychain encryption (safeStorage) is unavailable; the Vault Master Key cannot be cached on disk in plaintext.";
    }
    return undefined;
  }

  #probeSafeStorageUnavailableReason(): string | undefined {
    const structuralReason = this.#structuralUnavailableReason();
    if (structuralReason !== undefined) {
      return structuralReason;
    }
    try {
      if (!this.#safeStorage!.isEncryptionAvailable()) {
        const reason =
          "OS keychain encryption (safeStorage) is unavailable on this session; unlock with your Recovery Phrase in memory only.";
        this.#lastExplicitUnavailableReason = reason;
        return reason;
      }
      if (typeof this.#safeStorage!.getSelectedStorageBackend === "function") {
        const backend = this.#safeStorage!.getSelectedStorageBackend();
        if (backend === "basic_text") {
          const reason =
            "OS keyring backend fell back to basic_text; refusing to persist the Vault Master Key without OS keyring encryption.";
          this.#lastExplicitUnavailableReason = reason;
          return reason;
        }
      }
    } catch {
      const reason =
        "OS keychain encryption check failed; refusing to persist the Vault Master Key.";
      this.#lastExplicitUnavailableReason = reason;
      return reason;
    }
    this.#lastExplicitUnavailableReason = undefined;
    return undefined;
  }

  #passiveUnavailableReason(): string | undefined {
    const structuralReason = this.#structuralUnavailableReason();
    if (structuralReason !== undefined) {
      return structuralReason;
    }
    if (this.#platform === "darwin") {
      // On macOS, Electron safeStorage.isEncryptionAvailable() synchronously
      // invokes SecItemCopyMatching on the main thread and can trigger a
      // blocking SecurityAgent Keychain prompt after app signature changes.
      // Passive status checks stay lazy until an explicit store/load probes it.
      return this.#lastExplicitUnavailableReason;
    }
    return this.#probeSafeStorageUnavailableReason();
  }

  isEncryptionAvailable(): boolean {
    return this.#passiveUnavailableReason() === undefined;
  }

  async hasCachedVaultKey(): Promise<boolean> {
    if (this.#structuralUnavailableReason() !== undefined) return false;
    let envelope: EncryptedEnvelope | null;
    try {
      envelope = await readEnvelopeFile(this.vaultKeyPath);
    } catch {
      return false;
    }
    if (envelope === null) return false;
    if (this.#platform === "darwin") {
      return true;
    }
    return this.#probeSafeStorageUnavailableReason() === undefined;
  }

  async getStatus(): Promise<CompanionVaultKeyCacheStatus> {
    const structuralReason = this.#structuralUnavailableReason();
    if (structuralReason !== undefined) {
      return {
        encryptionAvailable: false,
        hasCachedVaultKey: false,
        hasCachedEntitlement: false,
        degradedReason: structuralReason,
      };
    }

    const [vaultEnvelope, entitlementEnvelope] = await Promise.all([
      readEnvelopeFile(this.vaultKeyPath).catch(() => null),
      readEnvelopeFile(this.entitlementPath).catch(() => null),
    ]);

    if (this.#platform === "darwin") {
      return {
        encryptionAvailable: this.#lastExplicitUnavailableReason === undefined,
        hasCachedVaultKey: vaultEnvelope !== null,
        hasCachedEntitlement: entitlementEnvelope !== null,
        ...(vaultEnvelope?.vaultId ? { vaultId: vaultEnvelope.vaultId } : {}),
        ...(vaultEnvelope?.updatedAt
          ? { updatedAt: vaultEnvelope.updatedAt }
          : {}),
        ...(this.#lastExplicitUnavailableReason !== undefined
          ? { degradedReason: this.#lastExplicitUnavailableReason }
          : {}),
      };
    }

    const degradedReason = this.#probeSafeStorageUnavailableReason();
    if (degradedReason !== undefined) {
      return {
        encryptionAvailable: false,
        hasCachedVaultKey: false,
        hasCachedEntitlement: false,
        degradedReason,
      };
    }
    return {
      encryptionAvailable: true,
      hasCachedVaultKey: vaultEnvelope !== null,
      hasCachedEntitlement: entitlementEnvelope !== null,
      ...(vaultEnvelope?.vaultId ? { vaultId: vaultEnvelope.vaultId } : {}),
      ...(vaultEnvelope?.updatedAt
        ? { updatedAt: vaultEnvelope.updatedAt }
        : {}),
    };
  }

  async storeVaultKey(
    request: DesktopCompanionStoreVaultKeyRequest,
  ): Promise<DesktopCompanionStoreVaultKeyResult> {
    const unavailableReason = this.#probeSafeStorageUnavailableReason();
    if (unavailableReason !== undefined) {
      return {
        ok: false,
        code: "SAFE_STORAGE_UNAVAILABLE",
        encryptionAvailable: false,
        message: unavailableReason,
      };
    }

    if (!request || typeof request !== "object") {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        encryptionAvailable: true,
        message: "Vault key request is required.",
      };
    }

    const decoded = decodeVaultMasterKey(request.vaultMasterKey);
    if (!decoded.ok) {
      return {
        ok: false,
        code: decoded.code,
        encryptionAvailable: true,
        message: decoded.message,
      };
    }

    let vaultId: string | undefined;
    if (request.vaultId !== undefined) {
      if (
        typeof request.vaultId !== "string" ||
        !VAULT_ID_RE.test(request.vaultId.trim())
      ) {
        decoded.bytes.fill(0);
        return {
          ok: false,
          code: "INVALID_REQUEST",
          encryptionAvailable: true,
          message: "Vault ID must be 1-128 safe identifier characters.",
        };
      }
      vaultId = request.vaultId.trim();
    }

    let entitlementToStore: string | null | undefined;
    if (request.offlineEntitlement === null) {
      entitlementToStore = null;
    } else if (request.offlineEntitlement !== undefined) {
      if (typeof request.offlineEntitlement !== "string") {
        decoded.bytes.fill(0);
        return {
          ok: false,
          code: "INVALID_REQUEST",
          encryptionAvailable: true,
          message: "Offline entitlement must be a string or null.",
        };
      }
      const trimmed = request.offlineEntitlement.trim();
      if (
        !trimmed ||
        trimmed.length > MAX_OFFLINE_ENTITLEMENT_CHARS ||
        hasControlChars(trimmed)
      ) {
        decoded.bytes.fill(0);
        return {
          ok: false,
          code: "INVALID_REQUEST",
          encryptionAvailable: true,
          message: "Offline entitlement is empty, malformed, or too large.",
        };
      }
      entitlementToStore = trimmed;
    }

    const updatedAt = this.#now().toISOString();
    const keyBase64 = decoded.bytes.toString("base64");
    const keyHex = decoded.bytes.toString("hex");
    try {
      let encryptedKey: Buffer;
      let encryptedEntitlement: Buffer | undefined;
      try {
        encryptedKey = Buffer.from(this.#safeStorage!.encryptString(keyBase64));
        if (typeof entitlementToStore === "string") {
          encryptedEntitlement = Buffer.from(
            this.#safeStorage!.encryptString(entitlementToStore),
          );
        }
      } catch (error) {
        const reason =
          "OS keychain encryption failed or was denied; refusing to persist the Vault Master Key.";
        this.#lastExplicitUnavailableReason = reason;
        this.#log?.warn("companion.vault_key_encrypt_failed", {
          error: sanitizeErrorForRenderer(error),
        });
        return {
          ok: false,
          code: "SAFE_STORAGE_UNAVAILABLE",
          encryptionAvailable: false,
          message: reason,
        };
      }

      if (
        encryptedKey.byteLength === 0 ||
        ciphertextContainsPlaintext(encryptedKey, [
          decoded.bytes,
          keyBase64,
          keyHex,
        ])
      ) {
        return {
          ok: false,
          code: "STORAGE_FAILED",
          encryptionAvailable: true,
          message:
            "Encrypted key output failed safety validation; refusing to persist.",
        };
      }
      if (
        typeof entitlementToStore === "string" &&
        (!encryptedEntitlement ||
          encryptedEntitlement.byteLength === 0 ||
          ciphertextContainsPlaintext(encryptedEntitlement, [
            entitlementToStore,
          ]))
      ) {
        return {
          ok: false,
          code: "STORAGE_FAILED",
          encryptionAvailable: true,
          message:
            "Encrypted entitlement output failed safety validation; refusing to persist.",
        };
      }

      const previousEnvelope = await readEnvelopeFile(this.vaultKeyPath).catch(
        () => null,
      );
      const keyEnvelope: EncryptedEnvelope = {
        version: ENVELOPE_VERSION,
        encoding: ENVELOPE_ENCODING,
        ciphertextBase64: encryptedKey.toString("base64"),
        ...(vaultId ? { vaultId } : {}),
        updatedAt,
      };
      await writePrivateFileAtomic(
        this.vaultKeyPath,
        `${JSON.stringify(keyEnvelope, null, 2)}\n`,
        { ensureDirMode700: true },
      );

      let hasCachedEntitlement = false;
      if (encryptedEntitlement) {
        const entitlementEnvelope: EncryptedEnvelope = {
          version: ENVELOPE_VERSION,
          encoding: ENVELOPE_ENCODING,
          ciphertextBase64: encryptedEntitlement.toString("base64"),
          ...(vaultId ? { vaultId } : {}),
          updatedAt,
        };
        await writePrivateFileAtomic(
          this.entitlementPath,
          `${JSON.stringify(entitlementEnvelope, null, 2)}\n`,
          { ensureDirMode700: true },
        );
        hasCachedEntitlement = true;
      } else if (
        entitlementToStore === null ||
        (vaultId &&
          previousEnvelope?.vaultId &&
          previousEnvelope.vaultId !== vaultId)
      ) {
        await secureDeleteFile(this.entitlementPath).catch(() => undefined);
        hasCachedEntitlement = false;
      } else {
        hasCachedEntitlement = Boolean(
          await readEnvelopeFile(this.entitlementPath).catch(() => null),
        );
      }

      this.#log?.info("companion.vault_key_stored", {
        has_vault_id: Boolean(vaultId),
        has_entitlement: hasCachedEntitlement,
      });
      return {
        ok: true,
        encryptionAvailable: true,
        ...(vaultId ? { vaultId } : {}),
        hasCachedEntitlement,
        updatedAt,
      };
    } catch (error) {
      this.#log?.warn("companion.vault_key_store_failed", {
        error: sanitizeErrorForRenderer(error),
      });
      return {
        ok: false,
        code: "STORAGE_FAILED",
        encryptionAvailable: true,
        message: sanitizeErrorForRenderer(error),
      };
    } finally {
      decoded.bytes.fill(0);
    }
  }

  async loadVaultKey(): Promise<DesktopCompanionLoadVaultKeyResult> {
    const unavailableReason = this.#probeSafeStorageUnavailableReason();
    if (unavailableReason !== undefined) {
      return {
        ok: false,
        code: "SAFE_STORAGE_UNAVAILABLE",
        encryptionAvailable: false,
        message: unavailableReason,
      };
    }

    let envelope: EncryptedEnvelope | null;
    try {
      envelope = await readEnvelopeFile(this.vaultKeyPath);
    } catch (error) {
      this.#log?.warn("companion.vault_key_read_failed", {
        error: sanitizeErrorForRenderer(error),
      });
      return {
        ok: false,
        code: "DECRYPT_FAILED",
        encryptionAvailable: true,
        message: "Cached Companion vault key could not be read.",
      };
    }
    if (!envelope) {
      return {
        ok: false,
        code: "NOT_FOUND",
        encryptionAvailable: true,
      };
    }

    let decryptedBase64: string;
    try {
      const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");
      decryptedBase64 = this.#safeStorage!.decryptString(ciphertext);
    } catch (error) {
      this.#log?.warn("companion.vault_key_decrypt_failed", {
        error: sanitizeErrorForRenderer(error),
      });
      return {
        ok: false,
        code: "DECRYPT_FAILED",
        encryptionAvailable: true,
        message: "Cached Companion vault key could not be decrypted.",
      };
    }

    const decoded = decodeVaultMasterKey(decryptedBase64);
    if (!decoded.ok) {
      return {
        ok: false,
        code: "DECRYPT_FAILED",
        encryptionAvailable: true,
        message: "Decrypted Companion vault key is invalid.",
      };
    }

    let offlineEntitlement: string | undefined;
    try {
      const entEnvelope = await readEnvelopeFile(this.entitlementPath);
      if (entEnvelope) {
        const decryptedEnt = this.#safeStorage!.decryptString(
          Buffer.from(entEnvelope.ciphertextBase64, "base64"),
        ).trim();
        if (
          decryptedEnt &&
          decryptedEnt.length <= MAX_OFFLINE_ENTITLEMENT_CHARS &&
          !hasControlChars(decryptedEnt)
        ) {
          offlineEntitlement = decryptedEnt;
        }
      }
    } catch (error) {
      this.#log?.warn("companion.entitlement_decrypt_failed", {
        error: sanitizeErrorForRenderer(error),
      });
    }

    const vaultMasterKey = new Uint8Array(decoded.bytes);
    const vaultMasterKeyBase64 = decoded.bytes.toString("base64");
    decoded.bytes.fill(0);
    return {
      ok: true,
      encryptionAvailable: true,
      vaultMasterKey,
      vaultMasterKeyBase64,
      ...(envelope.vaultId ? { vaultId: envelope.vaultId } : {}),
      ...(offlineEntitlement ? { offlineEntitlement } : {}),
      updatedAt: envelope.updatedAt,
    };
  }

  async clearVaultKey(): Promise<DesktopCompanionClearVaultKeyResult> {
    if (!this.#storageDir) {
      return { ok: true, clearedVaultKey: false, clearedEntitlement: false };
    }
    try {
      const [clearedVaultKey, clearedEntitlement] = await Promise.all([
        secureDeleteFile(this.vaultKeyPath),
        secureDeleteFile(this.entitlementPath),
      ]);
      const entries = await fs.readdir(this.#storageDir).catch(() => []);
      await Promise.all(
        entries
          .filter(
            (name) =>
              name.startsWith(`.${COMPANION_VAULT_KEY_FILENAME}.`) ||
              name.startsWith(`.${COMPANION_ENTITLEMENT_FILENAME}.`),
          )
          .map((name) =>
            secureDeleteFile(path.join(this.#storageDir, name)).catch(
              () => undefined,
            ),
          ),
      );
      this.#log?.info("companion.vault_key_cleared", {
        cleared_vault_key: clearedVaultKey,
        cleared_entitlement: clearedEntitlement,
      });
      return { ok: true, clearedVaultKey, clearedEntitlement };
    } catch (error) {
      this.#log?.warn("companion.vault_key_clear_failed", {
        error: sanitizeErrorForRenderer(error),
      });
      return {
        ok: false,
        code: "CLEAR_FAILED",
        message: sanitizeErrorForRenderer(error),
      };
    }
  }

  async saveRecoveryKit(
    request: DesktopCompanionRecoveryKitRequest,
  ): Promise<DesktopCompanionSaveRecoveryKitResult> {
    if (!request || typeof request !== "object") {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Recovery kit request is required.",
      };
    }

    const words = normalizeRecoveryPhrase(request.recoveryPhrase);
    if (!words) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: `Recovery phrase must contain exactly ${COMPANION_RECOVERY_WORD_COUNT} words.`,
      };
    }

    if (
      typeof request.vaultId !== "string" ||
      !VAULT_ID_RE.test(request.vaultId.trim())
    ) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Vault ID is required and must be a valid identifier.",
      };
    }
    const vaultId = request.vaultId.trim();

    let companionEndpoint: string | undefined;
    if (request.companionEndpoint !== undefined) {
      if (
        typeof request.companionEndpoint !== "string" ||
        !isValidCompanionEndpointUrl(request.companionEndpoint)
      ) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message: "Companion endpoint URL is invalid.",
        };
      }
      companionEndpoint = request.companionEndpoint.trim();
    }

    let accountLabel: string | undefined;
    if (request.accountLabel !== undefined) {
      const trimmed =
        typeof request.accountLabel === "string"
          ? request.accountLabel.trim()
          : "";
      if (!trimmed || trimmed.length > 200 || hasControlChars(trimmed)) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message: "Account label is invalid.",
        };
      }
      accountLabel = trimmed;
    }

    let createdAt = this.#now().toISOString();
    if (request.createdAt !== undefined) {
      const trimmed =
        typeof request.createdAt === "string" ? request.createdAt.trim() : "";
      if (!trimmed || trimmed.length > 64 || hasControlChars(trimmed)) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message: "Created timestamp is invalid.",
        };
      }
      createdAt = trimmed;
    }

    if (!this.#showSaveDialog) {
      return {
        ok: false,
        code: "SAVE_FAILED",
        message: "Native Save dialog is unavailable in this session.",
      };
    }

    const defaultPath = this.#downloadsDir
      ? path.join(this.#downloadsDir, COMPANION_RECOVERY_KIT_FILENAME)
      : COMPANION_RECOVERY_KIT_FILENAME;

    let chosen: SaveDialogReturnValue;
    try {
      chosen = await this.#showSaveDialog({
        title: "Save LingerX Companion Recovery Kit",
        defaultPath,
        filters: [{ name: "LingerX Recovery Kit", extensions: ["txt"] }],
        showsTagField: false,
      });
    } catch (error) {
      return {
        ok: false,
        code: "SAVE_FAILED",
        message: sanitizeErrorForRenderer(error),
      };
    }

    if (chosen.canceled || !chosen.filePath) {
      return { ok: false, code: "CANCELLED" };
    }

    const targetPath = path.resolve(chosen.filePath);
    const content = formatRecoveryKitText({
      words,
      vaultId,
      createdAt,
      ...(companionEndpoint ? { companionEndpoint } : {}),
      ...(accountLabel ? { accountLabel } : {}),
    });

    try {
      const sizeBytes = await writePrivateFileAtomic(targetPath, content);
      const canonical = await fs.realpath(targetPath).catch(() => targetPath);
      this.#log?.info("companion.recovery_kit_saved", {
        vault_id: vaultId,
        size_bytes: sizeBytes,
      });
      return {
        ok: true,
        path: canonical,
        filename: path.basename(canonical),
        sizeBytes,
      };
    } catch (error) {
      this.#log?.warn("companion.recovery_kit_save_failed", {
        vault_id: vaultId,
        error: sanitizeErrorForRenderer(error),
      });
      return {
        ok: false,
        code: "SAVE_FAILED",
        message: sanitizeErrorForRenderer(error),
      };
    }
  }
}

export interface ElectronCompanionStoreDeps {
  readonly getApp?: () =>
    | { getPath?: (name: "userData" | "downloads") => string }
    | undefined;
  readonly getDialog?: () =>
    | {
        showSaveDialog?: {
          (
            window: BaseWindow,
            options: SaveDialogOptions,
          ): Promise<SaveDialogReturnValue>;
          (options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
        };
      }
    | undefined;
  readonly getSafeStorage?: () => SafeStorageBackend | undefined;
  readonly getWindow: () => BaseWindow | undefined;
  readonly log?: Logger;
  readonly platform?: NodeJS.Platform;
}

function tryResolve<T>(getter: (() => T) | undefined): T | undefined {
  if (!getter) return undefined;
  try {
    return getter();
  } catch {
    return undefined;
  }
}

export function createElectronCompanionVaultKeyStore(
  deps: ElectronCompanionStoreDeps,
): CompanionVaultKeyStore {
  const safeGetPath = (name: "userData" | "downloads"): string => {
    try {
      const electronApp = tryResolve(deps.getApp);
      return typeof electronApp?.getPath === "function"
        ? electronApp.getPath(name)
        : "";
    } catch {
      return "";
    }
  };
  const userData = safeGetPath("userData");
  const downloadsDir = safeGetPath("downloads");
  const resolvedSafeStorage = tryResolve(deps.getSafeStorage);

  const safeStorageProxy: SafeStorageBackend | undefined =
    hasSafeStorageMethods(resolvedSafeStorage)
      ? {
          isEncryptionAvailable: () =>
            resolvedSafeStorage.isEncryptionAvailable(),
          encryptString: (plainText: string) =>
            resolvedSafeStorage.encryptString(plainText),
          decryptString: (encrypted: Buffer) =>
            resolvedSafeStorage.decryptString(encrypted),
          ...(typeof resolvedSafeStorage.getSelectedStorageBackend ===
          "function"
            ? {
                getSelectedStorageBackend: () =>
                  resolvedSafeStorage.getSelectedStorageBackend!(),
              }
            : {}),
        }
      : undefined;

  return new CompanionVaultKeyStore({
    storageDir: userData ? path.join(userData, "companion-vault") : "",
    downloadsDir,
    ...(safeStorageProxy ? { safeStorage: safeStorageProxy } : {}),
    showSaveDialog: async (options: SaveDialogOptions) => {
      const electronDialog = tryResolve(deps.getDialog);
      const showSave = electronDialog?.showSaveDialog;
      if (typeof showSave !== "function") {
        throw new Error("Native Save dialog is unavailable in this session.");
      }
      const parent = deps.getWindow();
      return parent && !parent.isDestroyed?.()
        ? showSave(parent, options)
        : showSave(options);
    },
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
  });
}

const companionSettingsPatchInput = z
  .object({
    companionEndpoint: z
      .union([
        z.null(),
        z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .refine(
            isValidCompanionEndpointUrl,
            "Companion endpoint must be an https URL (or loopback http URL)",
          ),
      ])
      .optional(),
    companionAutoSync: z.boolean().optional(),
    manualVirtualNetHosts: z
      .union([
        z.null(),
        z.string().max(4096),
        z.array(z.string().max(253)).max(MAX_MANUAL_VIRTUAL_NET_HOSTS * 2),
      ])
      .optional(),
  })
  .strict();

function isLoopbackControlUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

export type ManualVirtualNetHostsSyncMode = "explicit" | "startup";

export interface ManualVirtualNetHostsSyncRequest {
  readonly mode?: ManualVirtualNetHostsSyncMode;
  readonly hasPendingSync?: boolean;
}

export interface ManualVirtualNetHostsSyncResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly unsupported?: boolean;
  readonly skippedPush?: boolean;
  readonly remoteHosts?: readonly string[];
}

function stringArraysEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

export async function syncManualVirtualNetHostsToTeamHub(options: {
  readonly serverUrl?: string;
  readonly hosts: readonly string[];
  readonly readConfig?: () => Pick<DesktopConfig, "serverUrl" | "companion">;
  readonly mode?: ManualVirtualNetHostsSyncMode;
  readonly hasPendingSync?: boolean;
  readonly resolveAuthToken?: () => string | undefined;
  readonly resolveSessionCookie?: (
    serverUrl: string,
  ) => Promise<string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: Logger;
}): Promise<ManualVirtualNetHostsSyncResult> {
  const serverUrl = options.serverUrl?.trim();
  if (!serverUrl || !isLoopbackControlUrl(serverUrl)) {
    return { ok: false };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = options.resolveAuthToken?.();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const cookie = await options
    .resolveSessionCookie?.(serverUrl)
    .catch(() => undefined);
  if (cookie) {
    headers.Cookie = cookie;
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  timer.unref?.();
  try {
    const target = new URL("/v0/mobile/relays", serverUrl).toString();
    // Probe capability and current TeamHub state before mutating so mixed-version
    // older TeamHub servers never receive guaranteed-400 PATCH requests and stale
    // startup caches never clobber newer TeamHub state.
    const probeResponse = await fetchFn(target, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!probeResponse.ok) {
      options.log?.warn("companion.manual_virtual_net_hosts_probe_failed", {
        status: probeResponse.status,
      });
      return { ok: false, status: probeResponse.status };
    }
    let probeBody: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await probeResponse.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        probeBody = parsed as Record<string, unknown>;
      }
    } catch {
      probeBody = null;
    }
    const supportsVirtualLan = Boolean(
      probeBody &&
      (Array.isArray(probeBody.manual_virtual_net_hosts) ||
        Array.isArray(probeBody.vpn_addresses)),
    );
    if (!supportsVirtualLan) {
      return { ok: false, status: probeResponse.status, unsupported: true };
    }
    const remoteHosts = Array.isArray(probeBody?.manual_virtual_net_hosts)
      ? (probeBody.manual_virtual_net_hosts as unknown[]).filter(
          (entry): entry is string => typeof entry === "string",
        )
      : undefined;

    const mode = options.mode ?? "explicit";
    if (mode === "startup") {
      if (options.hasPendingSync) {
        if (remoteHosts && stringArraysEqual(remoteHosts, options.hosts)) {
          return {
            ok: true,
            status: probeResponse.status,
            skippedPush: true,
            remoteHosts,
          };
        }
      } else {
        if (remoteHosts !== undefined) {
          return {
            ok: true,
            status: probeResponse.status,
            skippedPush: true,
            remoteHosts,
          };
        }
        if (options.hosts.length === 0) {
          return {
            ok: true,
            status: probeResponse.status,
            skippedPush: true,
            remoteHosts: [],
          };
        }
      }
    }

    // A newer save may have completed while the capability GET was in flight.
    const latest = options.readConfig?.();
    if (
      latest &&
      (latest.serverUrl?.trim() !== serverUrl ||
        !stringArraysEqual(
          latest.companion?.manualVirtualNetHosts ?? [],
          options.hosts,
        ))
    ) {
      return { ok: false };
    }
    const response = await fetchFn(target, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        manual_virtual_net_hosts: [...options.hosts],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      options.log?.warn("companion.manual_virtual_net_hosts_sync_rejected", {
        status: response.status,
      });
      return { ok: false, status: response.status };
    }
    return {
      ok: true,
      status: response.status,
      remoteHosts: [...options.hosts],
    };
  } catch (error) {
    options.log?.warn("companion.manual_virtual_net_hosts_sync_failed", {
      error: sanitizeErrorForRenderer(error),
    });
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

const companionRecoveryKitInput = z
  .object({
    recoveryPhrase: z.union([
      z.string().min(1).max(2048),
      z.array(z.string().min(1).max(32)).max(64),
    ]),
    vaultId: z.string().trim().min(1).max(128),
    companionEndpoint: z.string().trim().min(1).max(2048).optional(),
    accountLabel: z.string().trim().min(1).max(200).optional(),
    createdAt: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export type CompanionIpcHandleRegistrar = (
  channel: string,
  handler: (...args: unknown[]) => unknown,
) => void;

export function registerCompanionVaultIpc(options: {
  readonly handle: CompanionIpcHandleRegistrar;
  readonly ctx: ModuleContext;
  readonly store: CompanionVaultKeysHost;
  readonly airGap?: CompanionAirGapAdapter;
  readonly syncManualVirtualNetHosts?: (
    hosts: readonly string[],
    request?: ManualVirtualNetHostsSyncRequest,
  ) =>
    | Promise<ManualVirtualNetHostsSyncResult | void>
    | ManualVirtualNetHostsSyncResult
    | void;
  readonly onManualVirtualNetHostsWritten?: () => void;
  readonly onManualVirtualNetHostsChanged?: (
    hosts: readonly string[],
  ) => Promise<void> | void;
}): void {
  const { handle, ctx, store } = options;
  const airGap =
    options.airGap ?? createConfigAirGapAdapter(() => ctx.config.get());

  const readSettings = async (): Promise<DesktopCompanionSettings> => {
    const cfg = ctx.config.get();
    const airGapped = airGap.isAirGapped();
    const companionAutoSync = cfg.companionAutoSync === true;
    const keyStatus = await store.getStatus();
    return {
      ...(cfg.companionEndpoint
        ? { companionEndpoint: cfg.companionEndpoint }
        : {}),
      companionAutoSync,
      effectiveAutoSync: companionAutoSync && !airGapped,
      airGapped,
      encryptionAvailable: keyStatus.encryptionAvailable,
      hasCachedVaultKey: keyStatus.hasCachedVaultKey,
      hasCachedEntitlement: keyStatus.hasCachedEntitlement,
      ...(keyStatus.vaultId ? { vaultId: keyStatus.vaultId } : {}),
      ...(keyStatus.updatedAt ? { updatedAt: keyStatus.updatedAt } : {}),
      ...(keyStatus.degradedReason
        ? { degradedReason: keyStatus.degradedReason }
        : {}),
      manualVirtualNetHosts: cfg.companion?.manualVirtualNetHosts ?? [],
    };
  };

  handle(IPC.companionHasCachedVaultKey, () => store.hasCachedVaultKey());

  handle(IPC.companionStoreVaultKey, async (rawRequest) => {
    const req = rejectForbiddenKeys(rawRequest);
    if (!req || typeof req !== "object" || Array.isArray(req)) {
      return store.storeVaultKey(
        null as unknown as DesktopCompanionStoreVaultKeyRequest,
      );
    }
    const candidate = req as Record<string, unknown>;
    const allowedKeys = new Set([
      "vaultMasterKey",
      "vaultId",
      "offlineEntitlement",
    ]);
    for (const key of Object.keys(candidate)) {
      if (!allowedKeys.has(key)) {
        const status = await store.getStatus();
        return {
          ok: false,
          code: "INVALID_REQUEST",
          encryptionAvailable: status.encryptionAvailable,
          message: `Unexpected property "${key}" in vault key request.`,
        } as const;
      }
    }
    return store.storeVaultKey({
      vaultMasterKey: candidate.vaultMasterKey as Uint8Array | string,
      ...(candidate.vaultId !== undefined
        ? { vaultId: candidate.vaultId as string }
        : {}),
      ...(candidate.offlineEntitlement !== undefined
        ? {
            offlineEntitlement: candidate.offlineEntitlement as string | null,
          }
        : {}),
    });
  });

  handle(IPC.companionLoadVaultKey, () => store.loadVaultKey());

  handle(IPC.companionClearVaultKey, () => store.clearVaultKey());

  handle(IPC.companionSaveRecoveryKit, (rawRequest) => {
    const parsed = companionRecoveryKitInput.safeParse(
      rejectForbiddenKeys(rawRequest),
    );
    if (!parsed.success) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Invalid Recovery Kit export request.",
      } as const;
    }
    return store.saveRecoveryKit(parsed.data);
  });

  handle(IPC.companionGetSettings, () => readSettings());

  handle(IPC.companionUpdateSettings, async (rawPatch) => {
    const parsed = companionSettingsPatchInput.parse(
      rejectForbiddenKeys(rawPatch),
    );
    const nextPatch: Record<string, unknown> = {};
    if (parsed.companionEndpoint !== undefined) {
      nextPatch.companionEndpoint = parsed.companionEndpoint ?? undefined;
    }
    if (parsed.companionAutoSync !== undefined) {
      nextPatch.companionAutoSync = parsed.companionAutoSync;
    }
    let validatedManualVirtualNetHosts: readonly string[] | undefined;
    if (parsed.manualVirtualNetHosts !== undefined) {
      if (parsed.manualVirtualNetHosts === null) {
        validatedManualVirtualNetHosts = [];
      } else {
        const validation =
          typeof parsed.manualVirtualNetHosts === "string"
            ? parseManualVirtualNetHosts(parsed.manualVirtualNetHosts)
            : validateManualVirtualNetHosts(parsed.manualVirtualNetHosts);
        if (!validation.ok) {
          throw new Error(
            validation.code === "TOO_MANY_HOSTS"
              ? `At most ${MAX_MANUAL_VIRTUAL_NET_HOSTS} manual virtual LAN hosts are allowed.`
              : `Invalid virtual LAN host "${validation.invalidValue ?? ""}".`,
          );
        }
        validatedManualVirtualNetHosts = validation.hosts;
      }
      nextPatch.companion = {
        ...ctx.config.get().companion,
        manualVirtualNetHosts: [...validatedManualVirtualNetHosts],
        manualVirtualNetHostsPendingSync: true,
      };
    }
    if (Object.keys(nextPatch).length > 0) {
      ctx.config.update(nextPatch);
      if (validatedManualVirtualNetHosts !== undefined) {
        options.onManualVirtualNetHostsWritten?.();
      }
    }
    if (
      validatedManualVirtualNetHosts !== undefined &&
      options.onManualVirtualNetHostsChanged
    ) {
      try {
        await options.onManualVirtualNetHostsChanged(
          validatedManualVirtualNetHosts,
        );
      } catch (error) {
        ctx.log.warn("companion.manual_virtual_net_hosts_refresh_failed", {
          error: sanitizeErrorForRenderer(error),
        });
      }
    }
    if (
      validatedManualVirtualNetHosts !== undefined &&
      options.syncManualVirtualNetHosts
    ) {
      try {
        const result = await options.syncManualVirtualNetHosts(
          validatedManualVirtualNetHosts,
          { mode: "explicit", hasPendingSync: true },
        );
        if (result === undefined || result.ok) {
          const latestCompanion = ctx.config.get().companion;
          const latestHosts = latestCompanion?.manualVirtualNetHosts ?? [];
          if (stringArraysEqual(latestHosts, validatedManualVirtualNetHosts)) {
            ctx.config.update({
              companion: {
                ...latestCompanion,
                manualVirtualNetHosts: [...latestHosts],
                manualVirtualNetHostsPendingSync: undefined,
              },
            });
          }
        }
      } catch (error) {
        ctx.log.warn("companion.manual_virtual_net_hosts_sync_failed", {
          error: sanitizeErrorForRenderer(error),
        });
      }
    }
    if (parsed.companionAutoSync === true && airGap.isAirGapped()) {
      recordCompanionActivity({
        target: ctx.config.get().companionEndpoint ?? "companion",
        kind: "sync",
        state: "blocked",
        reason: "air_gapped",
      });
    }
    return readSettings();
  });
}
