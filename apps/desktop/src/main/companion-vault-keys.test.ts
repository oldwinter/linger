import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import {
  COMPANION_ENTITLEMENT_FILENAME,
  COMPANION_RECOVERY_KIT_FILENAME,
  COMPANION_VAULT_KEY_FILENAME,
  CompanionVaultKeyStore,
  createConfigAirGapAdapter,
  createElectronCompanionVaultKeyStore,
  syncManualVirtualNetHostsToTeamHub,
  type SafeStorageBackend,
} from "./companion-vault-keys.js";
import { ConfigStore, isValidCompanionEndpointUrl } from "./config.js";
import {
  EXCLUDED_NAMES,
  collectDiagnostics,
  excludedFromDiagnostics,
} from "./diagnostics.js";
import {
  CompanionNetworkBlockedError,
  desktopActivity,
  observeCompanionFetch,
  recordCompanionActivity,
  withUpdatePeer,
} from "./network-activity.js";

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
const mockSafeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => false),
  encryptString: vi.fn((text: string) => Buffer.from(text, "utf8")),
  decryptString: vi.fn((buf: Buffer) => buf.toString("utf8")),
}));

vi.mock("electron", () => ({
  app: { focus: vi.fn(), getPath: vi.fn(() => "") },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => ipcHandlers.set(channel, handler),
    removeHandler: (channel: string) => ipcHandlers.delete(channel),
  },
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
  safeStorage: mockSafeStorage,
  shell: {},
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { LanguageModule } = await import("./language.js");
const { EventBus, ModuleHost } = await import("./modules.js");
const { stubModule } = await import("./test-support.js");

const SAMPLE_24_WORDS = [
  "abandon",
  "ability",
  "able",
  "about",
  "above",
  "absent",
  "absorb",
  "abstract",
  "absurd",
  "abuse",
  "access",
  "accident",
  "account",
  "accuse",
  "achieve",
  "acid",
  "acoustic",
  "acquire",
  "across",
  "act",
  "action",
  "actor",
  "actress",
  "actual",
] as const;

/**
 * Deterministic AES-256-GCM test stand-in for Electron `safeStorage` so tests
 * verify real encryption (ciphertext never contains plaintext) without needing
 * a live OS keychain in headless CI.
 */
function createMockAesSafeStorage(
  options: {
    readonly available?: boolean;
    readonly backend?: string;
  } = {},
): SafeStorageBackend {
  const secretKey = randomBytes(32);
  const available = options.available ?? true;
  return {
    isEncryptionAvailable: () => available,
    ...(options.backend
      ? { getSelectedStorageBackend: () => options.backend! }
      : {}),
    encryptString(plainText: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", secretKey, iv);
      const encrypted = Buffer.concat([
        cipher.update(plainText, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from("v10"), iv, tag, encrypted]);
    },
    decryptString(encrypted: Buffer): string {
      const prefix = encrypted.subarray(0, 3).toString("utf8");
      if (prefix !== "v10" || encrypted.byteLength < 3 + 12 + 16) {
        throw new Error("Corrupt ciphertext");
      }
      const iv = encrypted.subarray(3, 15);
      const tag = encrypted.subarray(15, 31);
      const body = encrypted.subarray(31);
      const decipher = createDecipheriv("aes-256-gcm", secretKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = "linger-companion-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  desktopActivity(true);
  ipcHandlers.clear();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("CompanionVaultKeyStore", () => {
  it("encrypts and decrypts a 32-byte VMK and optional offline entitlement without writing plaintext to disk", async () => {
    const root = await makeTempDir();
    const storageDir = path.join(root, "companion-vault");
    const downloadsDir = path.join(root, "downloads");
    const safeStorage = createMockAesSafeStorage({ backend: "keychain" });
    const store = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir,
      safeStorage,
      now: () => new Date("2026-12-13T12:00:00.000Z"),
    });

    expect(await store.hasCachedVaultKey()).toBe(false);

    const vmk = randomBytes(32);
    const vmkBase64 = vmk.toString("base64");
    const vmkHex = vmk.toString("hex");
    const entitlement =
      "eyJhbGciOiJFZERTQSJ9.eyJ0aWVyIjoicHJvIiwidmF1bHRJZCI6InZhdWx0XzEyMyJ9.sig_token_value";

    const stored = await store.storeVaultKey({
      vaultMasterKey: new Uint8Array(vmk),
      vaultId: "vault_123",
      offlineEntitlement: entitlement,
    });
    expect(stored).toEqual({
      ok: true,
      encryptionAvailable: true,
      vaultId: "vault_123",
      hasCachedEntitlement: true,
      updatedAt: "2026-12-13T12:00:00.000Z",
    });

    expect(await store.hasCachedVaultKey()).toBe(true);

    // Plaintext VMK (raw/base64/hex) and entitlement JWT must never appear on disk.
    const keyFileBytes = await fs.readFile(store.vaultKeyPath);
    const keyFileText = keyFileBytes.toString("utf8");
    expect(keyFileBytes.includes(vmk)).toBe(false);
    expect(keyFileText).not.toContain(vmkBase64);
    expect(keyFileText).not.toContain(vmkHex);
    expect(keyFileText).toContain("electron-safe-storage-v1");

    const entFileText = await fs.readFile(store.entitlementPath, "utf8");
    expect(entFileText).not.toContain(entitlement);
    expect(entFileText).not.toContain("sig_token_value");

    // Verify 0o600 file permissions and 0o700 directory permissions on POSIX.
    if (process.platform !== "win32") {
      expect((await fs.stat(storageDir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(store.vaultKeyPath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(store.entitlementPath)).mode & 0o777).toBe(0o600);
    }

    const loaded = await store.loadVaultKey();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error("expected ok");
    expect(Buffer.from(loaded.vaultMasterKey).equals(vmk)).toBe(true);
    expect(loaded.vaultMasterKeyBase64).toBe(vmkBase64);
    expect(loaded.vaultId).toBe("vault_123");
    expect(loaded.offlineEntitlement).toBe(entitlement);
    expect(loaded.updatedAt).toBe("2026-12-13T12:00:00.000Z");

    // Clearing entitlement explicitly with null preserves VMK while deleting entitlement.
    const withoutEnt = await store.storeVaultKey({
      vaultMasterKey: vmkHex,
      vaultId: "vault_123",
      offlineEntitlement: null,
    });
    expect(withoutEnt).toMatchObject({
      ok: true,
      hasCachedEntitlement: false,
    });
    const reloaded = await store.loadVaultKey();
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(Buffer.from(reloaded.vaultMasterKey).equals(vmk)).toBe(true);
      expect(reloaded.offlineEntitlement).toBeUndefined();
    }
  });

  it("supports base64url encoded 32-byte keys and rejects invalid lengths or zero keys", async () => {
    const root = await makeTempDir();
    const store = new CompanionVaultKeyStore({
      storageDir: path.join(root, "keys"),
      downloadsDir: root,
      safeStorage: createMockAesSafeStorage(),
    });

    const vmk = randomBytes(32);
    const vmkBase64Url = vmk.toString("base64url");
    const okRes = await store.storeVaultKey({ vaultMasterKey: vmkBase64Url });
    expect(okRes.ok).toBe(true);
    const loaded = await store.loadVaultKey();
    expect(loaded.ok && Buffer.from(loaded.vaultMasterKey).equals(vmk)).toBe(
      true,
    );

    expect(
      await store.storeVaultKey({ vaultMasterKey: new Uint8Array(16).fill(1) }),
    ).toMatchObject({ ok: false, code: "INVALID_KEY_LENGTH" });
    expect(
      await store.storeVaultKey({
        vaultMasterKey: randomBytes(31).toString("base64"),
      }),
    ).toMatchObject({ ok: false, code: "INVALID_KEY_LENGTH" });
    expect(
      await store.storeVaultKey({ vaultMasterKey: new Uint8Array(32) }),
    ).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(
      await store.storeVaultKey({ vaultMasterKey: "not!valid!base64" }),
    ).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
  });

  it("degrades safely without writing plaintext to disk when safeStorage is unavailable or basic_text", async () => {
    for (const variant of [
      { available: false, backend: undefined },
      { available: true, backend: "basic_text" },
    ]) {
      const root = await makeTempDir();
      const storageDir = path.join(root, "companion-vault");
      const store = new CompanionVaultKeyStore({
        storageDir,
        downloadsDir: root,
        safeStorage: createMockAesSafeStorage(variant),
      });

      const vmk = randomBytes(32);
      const storeResult = await store.storeVaultKey({
        vaultMasterKey: new Uint8Array(vmk),
        vaultId: "vault_degraded",
      });
      expect(storeResult).toMatchObject({
        ok: false,
        code: "SAFE_STORAGE_UNAVAILABLE",
        encryptionAvailable: false,
      });

      // Directory and files must never have been created.
      await expect(fs.access(storageDir)).rejects.toThrow();
      expect(await store.hasCachedVaultKey()).toBe(false);
      expect(await store.loadVaultKey()).toMatchObject({
        ok: false,
        code: "SAFE_STORAGE_UNAVAILABLE",
        encryptionAvailable: false,
      });
      const status = await store.getStatus();
      expect(status.encryptionAvailable).toBe(false);
      expect(status.degradedReason).toBeTruthy();
    }
  });

  it("refuses to persist if a misbehaving safeStorage backend leaks plaintext", async () => {
    const root = await makeTempDir();
    const storageDir = path.join(root, "keys");
    const leakyBackend: SafeStorageBackend = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, "utf8"),
      decryptString: (buf) => buf.toString("utf8"),
    };
    const store = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir: root,
      safeStorage: leakyBackend,
    });

    const result = await store.storeVaultKey({
      vaultMasterKey: new Uint8Array(randomBytes(32)),
    });
    expect(result).toMatchObject({
      ok: false,
      code: "STORAGE_FAILED",
    });
    await expect(fs.access(store.vaultKeyPath)).rejects.toThrow();
  });

  it("clears cached VMK, entitlement, and leftover staged temp files safely and idempotently", async () => {
    const root = await makeTempDir();
    const storageDir = path.join(root, "companion-vault");
    const store = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir: root,
      safeStorage: createMockAesSafeStorage(),
    });

    expect(await store.clearVaultKey()).toEqual({
      ok: true,
      clearedVaultKey: false,
      clearedEntitlement: false,
    });

    await store.storeVaultKey({
      vaultMasterKey: new Uint8Array(randomBytes(32)),
      vaultId: "vault_clear",
      offlineEntitlement: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1In0.sig",
    });
    const staleTmp = path.join(
      storageDir,
      `.${COMPANION_VAULT_KEY_FILENAME}.deadbeef.tmp`,
    );
    await fs.writeFile(staleTmp, "leftover", { mode: 0o600 });

    const cleared = await store.clearVaultKey();
    expect(cleared).toEqual({
      ok: true,
      clearedVaultKey: true,
      clearedEntitlement: true,
    });
    expect(await store.hasCachedVaultKey()).toBe(false);
    expect(await store.loadVaultKey()).toMatchObject({
      ok: false,
      code: "NOT_FOUND",
      encryptionAvailable: true,
    });
    await expect(fs.access(store.vaultKeyPath)).rejects.toThrow();
    await expect(fs.access(store.entitlementPath)).rejects.toThrow();
    await expect(fs.access(staleTmp)).rejects.toThrow();
  });

  it("exports a 24-word Recovery Kit via native Save Dialog with 0o600 permissions even when safeStorage is unavailable", async () => {
    const root = await makeTempDir();
    const downloadsDir = path.join(root, "downloads");
    await fs.mkdir(downloadsDir, { recursive: true });
    const targetFile = path.join(downloadsDir, COMPANION_RECOVERY_KIT_FILENAME);
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: targetFile,
    }));

    const store = new CompanionVaultKeyStore({
      storageDir: path.join(root, "keys"),
      downloadsDir,
      safeStorage: createMockAesSafeStorage({ available: false }),
      showSaveDialog,
      now: () => new Date("2026-12-13T12:34:56.000Z"),
    });

    const saved = await store.saveRecoveryKit({
      recoveryPhrase: SAMPLE_24_WORDS,
      vaultId: "vault_abc_01",
      companionEndpoint: "https://companion.lingerx.dev",
      accountLabel: "alice@example.com",
    });

    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("expected ok");
    expect(saved.filename).toBe(COMPANION_RECOVERY_KIT_FILENAME);
    expect(saved.sizeBytes).toBeGreaterThan(200);
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: targetFile,
        filters: [{ name: "LingerX Recovery Kit", extensions: ["txt"] }],
      }),
    );

    const written = await fs.readFile(saved.path, "utf8");
    expect(written).toContain("LINGERX COMPANION");
    expect(written).toContain("Vault ID:           vault_abc_01");
    expect(written).toContain("https://companion.lingerx.dev");
    expect(written).toContain("alice@example.com");
    expect(written).toContain("01. abandon");
    expect(written).toContain("24. actual");
    expect(written).toContain("OFFLINE RECOVERY INSTRUCTIONS");

    if (process.platform !== "win32") {
      expect((await fs.stat(saved.path)).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects non-24-word phrases before opening Save Dialog, handles cancel, and refuses symlink overwrite", async () => {
    const root = await makeTempDir();
    const showSaveDialog = vi.fn(async () => ({
      canceled: true,
      filePath: "",
    }));
    const store = new CompanionVaultKeyStore({
      storageDir: path.join(root, "keys"),
      downloadsDir: root,
      showSaveDialog,
    });

    expect(
      await store.saveRecoveryKit({
        recoveryPhrase: SAMPLE_24_WORDS.slice(0, 12),
        vaultId: "vault_short",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(
      await store.saveRecoveryKit({
        recoveryPhrase: `${SAMPLE_24_WORDS.join(" ")} extra`,
        vaultId: "vault_long",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(
      await store.saveRecoveryKit({
        recoveryPhrase: SAMPLE_24_WORDS.join(" "),
        vaultId: "../bad/id",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(showSaveDialog).not.toHaveBeenCalled();

    // Valid string phrase -> Save Dialog opens -> user cancels.
    expect(
      await store.saveRecoveryKit({
        recoveryPhrase: SAMPLE_24_WORDS.join(" "),
        vaultId: "vault_valid",
      }),
    ).toEqual({ ok: false, code: "CANCELLED" });
    expect(showSaveDialog).toHaveBeenCalledTimes(1);

    // Symlink target must be rejected.
    if (process.platform !== "win32") {
      const realTarget = path.join(root, "victim.txt");
      const linkPath = path.join(root, "link-recovery.txt");
      await fs.writeFile(realTarget, "untouched", "utf8");
      await fs.symlink(realTarget, linkPath);
      showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: linkPath,
      });
      const symlinkResult = await store.saveRecoveryKit({
        recoveryPhrase: SAMPLE_24_WORDS,
        vaultId: "vault_symlink",
      });
      expect(symlinkResult).toMatchObject({ ok: false, code: "SAVE_FAILED" });
      expect(await fs.readFile(realTarget, "utf8")).toBe("untouched");
    }
  });

  it("never calls safeStorage.isEncryptionAvailable on darwin during passive getStatus or hasCachedVaultKey checks (#1393)", async () => {
    const root = await makeTempDir();
    const storageDir = path.join(root, "companion-vault");
    const downloadsDir = path.join(root, "downloads");

    const createSpiedSafeStorage = () => {
      const inner = createMockAesSafeStorage({ backend: "keychain" });
      return {
        isEncryptionAvailable: vi.fn(() => inner.isEncryptionAvailable()),
        encryptString: vi.fn((text: string) => inner.encryptString(text)),
        decryptString: vi.fn((buf: Buffer) => inner.decryptString(buf)),
        getSelectedStorageBackend: vi.fn(() => "keychain"),
      };
    };

    // Case 1: Empty disk (no companion-vault.key or companion-entitlement.jwt).
    const emptySafeStorage = createSpiedSafeStorage();
    const emptyStore = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir,
      safeStorage: emptySafeStorage,
      platform: "darwin",
    });

    expect(await emptyStore.hasCachedVaultKey()).toBe(false);
    expect(emptyStore.isEncryptionAvailable()).toBe(true);
    expect(await emptyStore.getStatus()).toEqual({
      encryptionAvailable: true,
      hasCachedVaultKey: false,
      hasCachedEntitlement: false,
    });
    expect(emptySafeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(emptySafeStorage.getSelectedStorageBackend).not.toHaveBeenCalled();
    expect(emptySafeStorage.encryptString).not.toHaveBeenCalled();
    expect(emptySafeStorage.decryptString).not.toHaveBeenCalled();

    // Seed valid envelope files on disk using a separate store instance.
    const writer = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir,
      safeStorage: createMockAesSafeStorage(),
      platform: "darwin",
      now: () => new Date("2026-12-15T06:00:00.000Z"),
    });
    const stored = await writer.storeVaultKey({
      vaultMasterKey: new Uint8Array(randomBytes(32)),
      vaultId: "vault_darwin_cached",
      offlineEntitlement: "eyJhbGciOiJFZERTQSJ9.eyJ0aWVyIjoicHJvIn0.sig",
    });
    expect(stored.ok).toBe(true);

    // Case 2: Existing envelope files on disk must still be checked purely via filesystem.
    const cachedSafeStorage = createSpiedSafeStorage();
    const cachedStore = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir,
      safeStorage: cachedSafeStorage,
      platform: "darwin",
    });

    expect(await cachedStore.hasCachedVaultKey()).toBe(true);
    expect(cachedStore.isEncryptionAvailable()).toBe(true);
    expect(await cachedStore.getStatus()).toEqual({
      encryptionAvailable: true,
      hasCachedVaultKey: true,
      hasCachedEntitlement: true,
      vaultId: "vault_darwin_cached",
      updatedAt: "2026-12-15T06:00:00.000Z",
    });
    expect(cachedSafeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(cachedSafeStorage.getSelectedStorageBackend).not.toHaveBeenCalled();
    expect(cachedSafeStorage.encryptString).not.toHaveBeenCalled();
    expect(cachedSafeStorage.decryptString).not.toHaveBeenCalled();

    // Case 3: createElectronCompanionVaultKeyStore avoids probing safeStorage on darwin
    // when present, and reports unavailable when safeStorage is absent.
    const electronSafeStorage = createSpiedSafeStorage();
    const electronStore = createElectronCompanionVaultKeyStore({
      getApp: () => ({
        getPath: (name) => (name === "userData" ? root : downloadsDir),
      }),
      getSafeStorage: () => electronSafeStorage,
      getWindow: () => undefined,
      platform: "darwin",
    });
    expect(await electronStore.hasCachedVaultKey()).toBe(true);
    expect(await electronStore.getStatus()).toMatchObject({
      encryptionAvailable: true,
      hasCachedVaultKey: true,
      vaultId: "vault_darwin_cached",
    });
    expect(electronSafeStorage.isEncryptionAvailable).not.toHaveBeenCalled();

    const missingSafeStorageStore = createElectronCompanionVaultKeyStore({
      getApp: () => ({
        getPath: (name) => (name === "userData" ? root : downloadsDir),
      }),
      getSafeStorage: () => undefined,
      getWindow: () => undefined,
      platform: "darwin",
    });
    expect(await missingSafeStorageStore.hasCachedVaultKey()).toBe(false);
    expect(await missingSafeStorageStore.getStatus()).toMatchObject({
      encryptionAvailable: false,
      hasCachedVaultKey: false,
      hasCachedEntitlement: false,
    });
  });

  it("probes safeStorage on demand for explicit storeVaultKey and loadVaultKey on darwin and maps keychain denials cleanly", async () => {
    const root = await makeTempDir();
    const storageDir = path.join(root, "companion-vault");
    const inner = createMockAesSafeStorage();
    let keychainAvailable = true;
    let throwOnAvailability = false;
    let throwOnEncrypt = false;
    let throwOnDecrypt = false;

    const safeStorage = {
      isEncryptionAvailable: vi.fn(() => {
        if (throwOnAvailability) throw new Error("Keychain check denied");
        return keychainAvailable;
      }),
      encryptString: vi.fn((plain: string) => {
        if (throwOnEncrypt) throw new Error("Keychain authorization denied");
        return inner.encryptString(plain);
      }),
      decryptString: vi.fn((encrypted: Buffer) => {
        if (throwOnDecrypt) throw new Error("Keychain decryption denied");
        return inner.decryptString(encrypted);
      }),
    };

    const store = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir: root,
      safeStorage,
      platform: "darwin",
      now: () => new Date("2026-12-15T06:10:00.000Z"),
    });

    // Passive check before any explicit call never touches Keychain.
    expect(await store.getStatus()).toMatchObject({
      encryptionAvailable: true,
      hasCachedVaultKey: false,
    });
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();

    // Keychain unavailable / user denied during availability check -> SAFE_STORAGE_UNAVAILABLE.
    keychainAvailable = false;
    const vmk = randomBytes(32);
    expect(
      await store.storeVaultKey({
        vaultMasterKey: new Uint8Array(vmk),
        vaultId: "vault_darwin_1",
      }),
    ).toMatchObject({
      ok: false,
      code: "SAFE_STORAGE_UNAVAILABLE",
      encryptionAvailable: false,
    });
    expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(1);
    await expect(fs.access(store.vaultKeyPath)).rejects.toThrow();

    // Subsequent passive getStatus reports degraded state without re-probing Keychain.
    expect(await store.getStatus()).toMatchObject({
      encryptionAvailable: false,
      hasCachedVaultKey: false,
    });
    expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(1);

    // Throwing availability check -> SAFE_STORAGE_UNAVAILABLE (no uncaught throw).
    throwOnAvailability = true;
    expect(await store.loadVaultKey()).toMatchObject({
      ok: false,
      code: "SAFE_STORAGE_UNAVAILABLE",
      encryptionAvailable: false,
    });
    expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(2);
    throwOnAvailability = false;

    // Throwing encryptString (e.g. user denies Keychain prompt) -> SAFE_STORAGE_UNAVAILABLE, no disk write.
    keychainAvailable = true;
    throwOnEncrypt = true;
    expect(
      await store.storeVaultKey({
        vaultMasterKey: new Uint8Array(vmk),
        vaultId: "vault_darwin_1",
      }),
    ).toMatchObject({
      ok: false,
      code: "SAFE_STORAGE_UNAVAILABLE",
      encryptionAvailable: false,
    });
    await expect(fs.access(store.vaultKeyPath)).rejects.toThrow();
    throwOnEncrypt = false;

    // Successful explicit store + load recovers status cleanly.
    expect(
      await store.storeVaultKey({
        vaultMasterKey: new Uint8Array(vmk),
        vaultId: "vault_darwin_1",
      }),
    ).toMatchObject({
      ok: true,
      encryptionAvailable: true,
      vaultId: "vault_darwin_1",
    });
    const probeCountAfterStore =
      safeStorage.isEncryptionAvailable.mock.calls.length;
    expect(await store.getStatus()).toMatchObject({
      encryptionAvailable: true,
      hasCachedVaultKey: true,
      vaultId: "vault_darwin_1",
    });
    expect(safeStorage.isEncryptionAvailable).toHaveBeenCalledTimes(
      probeCountAfterStore,
    );

    const loaded = await store.loadVaultKey();
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(Buffer.from(loaded.vaultMasterKey).equals(vmk)).toBe(true);
    }

    // Throwing decryptString -> DECRYPT_FAILED without uncaught exception.
    throwOnDecrypt = true;
    expect(await store.loadVaultKey()).toMatchObject({
      ok: false,
      code: "DECRYPT_FAILED",
      encryptionAvailable: true,
    });
  });

  it("preserves Linux basic_text and non-darwin unavailable degradation while avoiding safeStorage probes when no key file exists", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const root = await makeTempDir();
      const storageDir = path.join(root, "companion-vault");
      const inner = createMockAesSafeStorage({ available: false });
      const unavailableSafeStorage = {
        isEncryptionAvailable: vi.fn(() => inner.isEncryptionAvailable()),
        encryptString: vi.fn((text: string) => inner.encryptString(text)),
        decryptString: vi.fn((buf: Buffer) => inner.decryptString(buf)),
      };
      const store = new CompanionVaultKeyStore({
        storageDir,
        downloadsDir: root,
        safeStorage: unavailableSafeStorage,
        platform,
      });

      // Missing vault key file returns false immediately without probing safeStorage.
      expect(await store.hasCachedVaultKey()).toBe(false);
      expect(
        unavailableSafeStorage.isEncryptionAvailable,
      ).not.toHaveBeenCalled();

      // Passive getStatus on non-darwin still probes availability immediately.
      const status = await store.getStatus();
      expect(status).toMatchObject({
        encryptionAvailable: false,
        hasCachedVaultKey: false,
        hasCachedEntitlement: false,
      });
      expect(status.degradedReason).toBeTruthy();
      expect(
        unavailableSafeStorage.isEncryptionAvailable,
      ).toHaveBeenCalledTimes(1);
    }

    // Linux basic_text fallback degrades both getStatus() and hasCachedVaultKey()
    // even when a vault key envelope already exists on disk.
    const linuxRoot = await makeTempDir();
    const linuxStorageDir = path.join(linuxRoot, "companion-vault");
    const linuxWriter = new CompanionVaultKeyStore({
      storageDir: linuxStorageDir,
      downloadsDir: linuxRoot,
      safeStorage: createMockAesSafeStorage({ backend: "gnome_libsecret" }),
      platform: "linux",
    });
    expect(
      (
        await linuxWriter.storeVaultKey({
          vaultMasterKey: new Uint8Array(randomBytes(32)),
          vaultId: "vault_linux_1",
        })
      ).ok,
    ).toBe(true);

    const basicTextStorage = createMockAesSafeStorage({
      available: true,
      backend: "basic_text",
    });
    const degradedLinuxStore = new CompanionVaultKeyStore({
      storageDir: linuxStorageDir,
      downloadsDir: linuxRoot,
      safeStorage: basicTextStorage,
      platform: "linux",
    });

    expect(await degradedLinuxStore.hasCachedVaultKey()).toBe(false);
    const degradedStatus = await degradedLinuxStore.getStatus();
    expect(degradedStatus).toMatchObject({
      encryptionAvailable: false,
      hasCachedVaultKey: false,
      hasCachedEntitlement: false,
    });
    expect(degradedStatus.degradedReason).toContain("basic_text");
  });
});

describe("Companion diagnostics guard, config, and network activity", () => {
  it("excludes all Companion key, entitlement, and recovery files from diagnostics across both guards", async () => {
    const filenames = [
      COMPANION_VAULT_KEY_FILENAME,
      COMPANION_ENTITLEMENT_FILENAME,
      COMPANION_RECOVERY_KIT_FILENAME,
    ];
    for (const filename of filenames) {
      expect(EXCLUDED_NAMES.has(filename)).toBe(true);
      for (const sample of [
        `/Users/alice/Library/Application Support/LingerX/companion-vault/${filename}`,
        `C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\companion-vault\\${filename.toUpperCase()}`,
      ]) {
        expect(excludedFromDiagnostics(sample), sample).toBe(true);
      }
    }

    // Even if dropped into userData/logs, collectDiagnostics must omit all three.
    const root = await makeTempDir();
    const userData = path.join(root, "userData");
    const output = path.join(root, "out");
    await fs.mkdir(path.join(userData, "logs"), { recursive: true });
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(
      path.join(userData, "logs", "main.log"),
      "companion status ok\n",
    );
    for (const filename of filenames) {
      await fs.writeFile(
        path.join(userData, "logs", filename),
        "SUPER_SECRET_COMPANION_MATERIAL",
      );
    }

    const prepared = await collectDiagnostics({
      userData,
      homes: [],
      output,
      summary: { test: true },
    });
    expect(prepared.entries).toContain("desktop/logs/main.log");
    for (const filename of filenames) {
      expect(prepared.entries.some((entry) => entry.endsWith(filename))).toBe(
        false,
      );
    }
  });

  it("validates companionEndpoint safely and reads external air-gap state via thin adapter", async () => {
    expect(isValidCompanionEndpointUrl("https://companion.lingerx.dev")).toBe(
      true,
    );
    expect(isValidCompanionEndpointUrl("http://127.0.0.1:8787")).toBe(true);
    expect(isValidCompanionEndpointUrl("http://localhost:8787")).toBe(true);
    expect(isValidCompanionEndpointUrl("http://companion.lingerx.dev")).toBe(
      false,
    );
    expect(
      isValidCompanionEndpointUrl("https://user:pass@companion.lingerx.dev"),
    ).toBe(false);
    expect(isValidCompanionEndpointUrl("javascript:alert(1)")).toBe(false);

    const root = await makeTempDir();
    const file = path.join(root, "config.json");
    const store = new ConfigStore(file);
    expect(store.get().companionEndpoint).toBeUndefined();
    expect(store.get().companionAutoSync).toBeUndefined();

    store.update({
      companionEndpoint: "https://companion.lingerx.dev",
      companionAutoSync: true,
    });
    expect(new ConfigStore(file).get()).toMatchObject({
      companionEndpoint: "https://companion.lingerx.dev",
      companionAutoSync: true,
    });

    // Thin air-gap adapter honors external air-gap flags without touching config schema.
    expect(createConfigAirGapAdapter(() => ({})).isAirGapped()).toBe(false);
    expect(
      createConfigAirGapAdapter(() => ({ airGapped: true })).isAirGapped(),
    ).toBe(true);
    expect(
      createConfigAirGapAdapter(() => ({
        airGap: { enabled: true },
      })).isAirGapped(),
    ).toBe(true);
  });

  it("records Companion metadata checks, outbound traffic, and air-gapped blocks without leaking paths or secrets", async () => {
    recordCompanionActivity({
      target:
        "https://user:secret@companion.lingerx.dev/v1/vaults/v1?jwt=tok_xyz999",
      kind: "entitlement",
      state: "blocked",
      reason: "air_gapped",
      sent: 999,
      received: 999,
    });
    const blockedEvents = desktopActivity(false);
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toMatchObject({
      target: "companion.lingerx.dev",
      boundary: "internet",
      source: "companion",
      kind: "entitlement",
      state: "blocked",
      reason: "air_gapped",
      sent: 0,
      received: 0,
      estimated: false,
    });
    expect(JSON.stringify(blockedEvents)).not.toMatch(
      /secret|vaults|jwt|tok_xyz999/,
    );

    desktopActivity(true);

    // observeCompanionFetch blocks before connecting when air-gapped.
    const spyFetch = vi.fn<typeof fetch>();
    const blockedFetch = observeCompanionFetch(spyFetch, {
      kind: "metadata",
      isBlocked: () => "air_gapped",
    });
    await expect(
      blockedFetch("https://companion.lingerx.dev/v1/meta?secret=top"),
    ).rejects.toBeInstanceOf(CompanionNetworkBlockedError);
    expect(spyFetch).not.toHaveBeenCalled();
    const afterBlock = desktopActivity(false);
    expect(afterBlock.at(-1)).toMatchObject({
      target: "companion.lingerx.dev",
      source: "companion",
      kind: "metadata",
      state: "blocked",
      reason: "air_gapped",
    });
    expect(JSON.stringify(afterBlock)).not.toContain("top");

    desktopActivity(true);

    // observeCompanionFetch records live outbound metadata request cleanly.
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok","vault":"hidden"}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const observed = observeCompanionFetch(
        async (input, init) =>
          withUpdatePeer(await fetch(input, init), "127.0.0.1"),
        { kind: "metadata" },
      );
      const response = await observed(
        `${base}/v1/private-vault-probe?token=supersecret`,
      );
      expect(await response.text()).toContain('"status":"ok"');
      const events = desktopActivity(false);
      expect(events.some((e) => e.source === "companion")).toBe(true);
      expect(events.some((e) => e.state === "complete")).toBe(true);
      expect(events.reduce((sum, e) => sum + e.received, 0)).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toMatch(
        /supersecret|hidden|private-vault-probe/,
      );
    } finally {
      server.close();
    }
  });
});

describe("DesktopIpcModule companion IPC handlers", () => {
  it("exposes all 7 origin-checked companion endpoints and honors the air-gap adapter", async () => {
    const root = await makeTempDir();
    const SERVER = "http://localhost:3000";
    const config = new ConfigStore(path.join(root, "config.json"), {
      serverUrl: SERVER,
    });
    const downloadsDir = path.join(root, "downloads");
    await fs.mkdir(downloadsDir, { recursive: true });
    const recoveryOut = path.join(
      downloadsDir,
      COMPANION_RECOVERY_KIT_FILENAME,
    );
    const keyStore = new CompanionVaultKeyStore({
      storageDir: path.join(root, "companion-vault"),
      downloadsDir,
      safeStorage: createMockAesSafeStorage(),
      showSaveDialog: vi.fn(async () => ({
        canceled: false,
        filePath: recoveryOut,
      })),
    });

    let airGapped = false;
    const mainFrame = { origin: SERVER };
    const contents = {
      mainFrame,
      getURL: () => SERVER,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const validEvent = { sender: contents, senderFrame: mainFrame };
    const evilEvent = {
      sender: contents,
      senderFrame: { origin: "https://evil.example" },
    };

    const powerGuard = {
      ...stubModule("PowerGuard"),
      active: () => false,
      alwaysOn: () => false,
      setAlwaysOn: vi.fn(),
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "connected",
      state: () => "ready",
      running: () => 0,
      networkActivity: { read: vi.fn(async () => null) },
    };
    const workspaceGrants = {
      ...stubModule("WorkspaceGrants"),
      list: () => [],
      pick: async () => null,
      revoke: vi.fn(),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" }),
    };
    const windowManager = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
    };

    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        workspaceGrants,
        updater,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        windowManager,
        new DesktopIpcModule({
          defaultDisplayName: "test-host",
          companionVaultKeys: keyStore,
          companionAirGap: { isAirGapped: () => airGapped },
        }),
      ],
      {
        config,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus: new EventBus(),
      },
    );

    await host.start();
    try {
      const channels = [
        IPC.companionHasCachedVaultKey,
        IPC.companionStoreVaultKey,
        IPC.companionLoadVaultKey,
        IPC.companionClearVaultKey,
        IPC.companionSaveRecoveryKit,
        IPC.companionGetSettings,
        IPC.companionUpdateSettings,
      ];
      for (const channel of channels) {
        expect(ipcHandlers.has(channel), channel).toBe(true);
        expect(() => ipcHandlers.get(channel)!(evilEvent)).toThrow(
          "Not allowed",
        );
      }

      const invoke = async <T>(
        channel: string,
        ...args: unknown[]
      ): Promise<T> =>
        (await ipcHandlers.get(channel)!(validEvent, ...args)) as T;

      expect(await invoke<boolean>(IPC.companionHasCachedVaultKey)).toBe(false);

      const vmk = randomBytes(32);
      const storeRes = await invoke<{ ok: boolean; vaultId?: string }>(
        IPC.companionStoreVaultKey,
        {
          vaultMasterKey: new Uint8Array(vmk),
          vaultId: "vault_ipc_1",
          offlineEntitlement: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1In0.ipc",
        },
      );
      expect(storeRes).toMatchObject({ ok: true, vaultId: "vault_ipc_1" });
      expect(await invoke<boolean>(IPC.companionHasCachedVaultKey)).toBe(true);

      const loadRes = await invoke<{
        ok: boolean;
        vaultMasterKey?: Uint8Array;
        offlineEntitlement?: string;
      }>(IPC.companionLoadVaultKey);
      expect(loadRes.ok).toBe(true);
      expect(Buffer.from(loadRes.vaultMasterKey!).equals(vmk)).toBe(true);
      expect(loadRes.offlineEntitlement).toBe(
        "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1In0.ipc",
      );

      const kitRes = await invoke<{ ok: boolean; path?: string }>(
        IPC.companionSaveRecoveryKit,
        {
          recoveryPhrase: SAMPLE_24_WORDS,
          vaultId: "vault_ipc_1",
        },
      );
      expect(kitRes.ok).toBe(true);
      expect(await fs.readFile(kitRes.path!, "utf8")).toContain("vault_ipc_1");

      // Settings update & Air-Gapped Mode thin adapter behavior.
      const updated = await invoke<{
        companionEndpoint?: string;
        companionAutoSync: boolean;
        effectiveAutoSync: boolean;
        airGapped: boolean;
        hasCachedVaultKey: boolean;
      }>(IPC.companionUpdateSettings, {
        companionEndpoint: "https://companion.lingerx.dev",
        companionAutoSync: true,
      });
      expect(updated).toMatchObject({
        companionEndpoint: "https://companion.lingerx.dev",
        companionAutoSync: true,
        effectiveAutoSync: true,
        airGapped: false,
        hasCachedVaultKey: true,
      });

      // Reject attempting to inject airGapped or prototype pollution into companion.updateSettings.
      await expect(
        invoke(IPC.companionUpdateSettings, { airGapped: false }),
      ).rejects.toThrow();
      await expect(
        invoke(
          IPC.companionUpdateSettings,
          JSON.parse('{"__proto__":{"polluted":true}}'),
        ),
      ).rejects.toThrow("Invalid IPC payload");

      // When Air-Gapped Mode turns on externally, effectiveAutoSync becomes false
      // and enabling companionAutoSync records a blocked network activity event.
      airGapped = true;
      desktopActivity(true);
      const airGappedSettings = await invoke<{
        companionAutoSync: boolean;
        effectiveAutoSync: boolean;
        airGapped: boolean;
      }>(IPC.companionUpdateSettings, { companionAutoSync: true });
      expect(airGappedSettings).toMatchObject({
        companionAutoSync: true,
        effectiveAutoSync: false,
        airGapped: true,
      });
      expect(desktopActivity(false).at(-1)).toMatchObject({
        source: "companion",
        state: "blocked",
        reason: "air_gapped",
      });

      const fetched = await invoke<{
        airGapped: boolean;
        effectiveAutoSync: boolean;
      }>(IPC.companionGetSettings);
      expect(fetched).toMatchObject({
        airGapped: true,
        effectiveAutoSync: false,
      });

      const cleared = await invoke<{ ok: boolean; clearedVaultKey: boolean }>(
        IPC.companionClearVaultKey,
      );
      expect(cleared).toMatchObject({ ok: true, clearedVaultKey: true });
      expect(await invoke<boolean>(IPC.companionHasCachedVaultKey)).toBe(false);
    } finally {
      await host.stop("quit");
    }
  });

  it("does not invoke safeStorage.isEncryptionAvailable on darwin when handling companion.get-settings or companion.has-cached-vault-key", async () => {
    const root = await makeTempDir();
    const SERVER = "http://localhost:3000";
    const config = new ConfigStore(path.join(root, "config.json"), {
      serverUrl: SERVER,
    });
    const storageDir = path.join(root, "companion-vault");
    const downloadsDir = path.join(root, "downloads");
    const inner = createMockAesSafeStorage({ backend: "keychain" });
    const spiedSafeStorage = {
      isEncryptionAvailable: vi.fn(() => inner.isEncryptionAvailable()),
      encryptString: vi.fn((text: string) => inner.encryptString(text)),
      decryptString: vi.fn((buf: Buffer) => inner.decryptString(buf)),
      getSelectedStorageBackend: vi.fn(() => "keychain"),
    };

    const keyStore = new CompanionVaultKeyStore({
      storageDir,
      downloadsDir,
      safeStorage: spiedSafeStorage,
      platform: "darwin",
      now: () => new Date("2026-12-15T06:20:00.000Z"),
    });

    const mainFrame = { origin: SERVER };
    const contents = {
      mainFrame,
      getURL: () => SERVER,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const validEvent = { sender: contents, senderFrame: mainFrame };

    const powerGuard = {
      ...stubModule("PowerGuard"),
      active: () => false,
      alwaysOn: () => false,
      setAlwaysOn: vi.fn(),
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "connected",
      state: () => "ready",
      running: () => 0,
      networkActivity: { read: vi.fn(async () => null) },
    };
    const workspaceGrants = {
      ...stubModule("WorkspaceGrants"),
      list: () => [],
      pick: async () => null,
      revoke: vi.fn(),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" }),
    };
    const windowManager = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
    };

    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        workspaceGrants,
        updater,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        windowManager,
        new DesktopIpcModule({
          defaultDisplayName: "test-host",
          companionVaultKeys: keyStore,
        }),
      ],
      {
        config,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus: new EventBus(),
      },
    );

    await host.start();
    try {
      const invoke = async <T>(
        channel: string,
        ...args: unknown[]
      ): Promise<T> =>
        (await ipcHandlers.get(channel)!(validEvent, ...args)) as T;

      // Empty state: opening Settings > Companion calls getSettings and must not probe Keychain.
      expect(await invoke<boolean>(IPC.companionHasCachedVaultKey)).toBe(false);
      expect(
        await invoke<{
          encryptionAvailable: boolean;
          hasCachedVaultKey: boolean;
          hasCachedEntitlement: boolean;
        }>(IPC.companionGetSettings),
      ).toMatchObject({
        encryptionAvailable: true,
        hasCachedVaultKey: false,
        hasCachedEntitlement: false,
      });
      expect(spiedSafeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(spiedSafeStorage.getSelectedStorageBackend).not.toHaveBeenCalled();

      // Seed an encrypted envelope on disk out-of-band, then verify passive IPC reads still avoid Keychain.
      const seeder = new CompanionVaultKeyStore({
        storageDir,
        downloadsDir,
        safeStorage: createMockAesSafeStorage(),
        platform: "darwin",
        now: () => new Date("2026-12-15T06:20:00.000Z"),
      });
      expect(
        (
          await seeder.storeVaultKey({
            vaultMasterKey: new Uint8Array(randomBytes(32)),
            vaultId: "vault_ipc_darwin",
          })
        ).ok,
      ).toBe(true);

      expect(await invoke<boolean>(IPC.companionHasCachedVaultKey)).toBe(true);
      expect(
        await invoke<{
          encryptionAvailable: boolean;
          hasCachedVaultKey: boolean;
          vaultId?: string;
        }>(IPC.companionGetSettings),
      ).toMatchObject({
        encryptionAvailable: true,
        hasCachedVaultKey: true,
        vaultId: "vault_ipc_darwin",
      });
      expect(spiedSafeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(spiedSafeStorage.getSelectedStorageBackend).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("persists companion.manualVirtualNetHosts via IPC, rejects invalid entries, and syncs to TeamHub", async () => {
    const tmpDir = await makeTempDir();
    const configPath = path.join(tmpDir, "config.json");
    const config = new ConfigStore(configPath);
    const SERVER = "http://127.0.0.1:8080";
    config.update({ serverUrl: SERVER });
    const keyStore = new CompanionVaultKeyStore({
      storageDir: path.join(tmpDir, "vault"),
      downloadsDir: path.join(tmpDir, "downloads"),
      safeStorage: createMockAesSafeStorage(),
    });
    const syncedSnapshots: (readonly string[])[] = [];

    ipcHandlers.clear();
    const mainFrame = { origin: SERVER };
    const contents = {
      mainFrame,
      getURL: () => SERVER,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const validEvent = { sender: contents, senderFrame: mainFrame };

    const powerGuard = {
      ...stubModule("PowerGuard"),
      active: () => false,
      alwaysOn: () => false,
      setAlwaysOn: vi.fn(),
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "connected",
      state: () => "ready",
      running: () => 0,
      networkActivity: { read: vi.fn(async () => null) },
    };
    const workspaceGrants = {
      ...stubModule("WorkspaceGrants"),
      list: () => [],
      pick: async () => null,
      revoke: vi.fn(),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" }),
    };
    const windowManager = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
    };

    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        workspaceGrants,
        updater,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        windowManager,
        new DesktopIpcModule({
          defaultDisplayName: "test-host",
          companionVaultKeys: keyStore,
          syncManualVirtualNetHosts: (hosts, req) => {
            if (req?.mode !== "startup") {
              syncedSnapshots.push([...hosts]);
            }
          },
        }),
      ],
      {
        config,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus: new EventBus(),
      },
    );

    await host.start();
    try {
      const invoke = async <T>(
        channel: string,
        ...args: unknown[]
      ): Promise<T> =>
        (await ipcHandlers.get(channel)!(validEvent, ...args)) as T;

      const updated = await invoke<{ manualVirtualNetHosts?: string[] }>(
        IPC.companionUpdateSettings,
        {
          manualVirtualNetHosts:
            "10.126.126.2\uff0c10.200.0.5, studio.easytier.local",
        },
      );
      expect(updated.manualVirtualNetHosts).toEqual([
        "10.126.126.2",
        "10.200.0.5",
        "studio.easytier.local",
      ]);
      expect(config.get().companion?.manualVirtualNetHosts).toEqual([
        "10.126.126.2",
        "10.200.0.5",
        "studio.easytier.local",
      ]);
      expect(syncedSnapshots).toEqual([
        ["10.126.126.2", "10.200.0.5", "studio.easytier.local"],
      ]);

      await expect(
        invoke(IPC.companionUpdateSettings, {
          manualVirtualNetHosts: ["10.126.126.2:39081"],
        }),
      ).rejects.toThrow(/Invalid virtual LAN host/i);

      await expect(
        invoke(IPC.companionUpdateSettings, {
          manualVirtualNetHosts: [
            "10.1.0.1",
            "10.1.0.2",
            "10.1.0.3",
            "10.1.0.4",
            "10.1.0.5",
            "10.1.0.6",
            "10.1.0.7",
            "10.1.0.8",
            "10.1.0.9",
          ],
        }),
      ).rejects.toThrow(/At most 8/i);

      const cleared = await invoke<{ manualVirtualNetHosts?: string[] }>(
        IPC.companionUpdateSettings,
        { manualVirtualNetHosts: null },
      );
      expect(cleared.manualVirtualNetHosts).toEqual([]);
      expect(syncedSnapshots[syncedSnapshots.length - 1]).toEqual([]);
    } finally {
      await host.stop("quit");
    }
  });

  it("syncManualVirtualNetHostsToTeamHub probes capability before PATCH, refuses legacy/remote servers, and prevents stale startup overwrites", async () => {
    const requests: Array<{
      url: string;
      method?: string;
      auth?: string;
      body?: string;
    }> = [];
    let probePayload: Record<string, unknown> = {
      items: [],
      links_off: false,
      vpn_addresses: [],
      manual_virtual_net_hosts: [],
    };
    const fetchMock: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requests.push({
        url,
        method: init?.method,
        auth: headers.get("authorization") ?? undefined,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (init?.method === "GET") {
        return new Response(JSON.stringify(probePayload), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    // 1. Explicit save on modern TeamHub: GET capability probe -> PATCH.
    const loopbackRes = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "http://127.0.0.1:8080",
      hosts: ["10.126.126.2"],
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(loopbackRes).toEqual({
      ok: true,
      status: 200,
      remoteHosts: ["10.126.126.2"],
    });
    expect(requests).toEqual([
      {
        url: "http://127.0.0.1:8080/v0/mobile/relays",
        method: "GET",
        auth: "Bearer local-secret-token",
        body: undefined,
      },
      {
        url: "http://127.0.0.1:8080/v0/mobile/relays",
        method: "PATCH",
        auth: "Bearer local-secret-token",
        body: JSON.stringify({ manual_virtual_net_hosts: ["10.126.126.2"] }),
      },
    ]);

    // 2. Non-loopback remote targets are always refused without network calls.
    requests.length = 0;
    const remoteRes = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "https://remote.example.com",
      hosts: ["10.126.126.2"],
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(remoteRes).toEqual({ ok: false });
    expect(requests).toHaveLength(0);

    // 3. Legacy TeamHub lacking manual_virtual_net_hosts/vpn_addresses skips PATCH cleanly.
    requests.length = 0;
    probePayload = { items: [], links_off: false };
    const legacyRes = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "http://127.0.0.1:8080",
      hosts: ["10.126.126.2"],
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(legacyRes).toEqual({ ok: false, status: 200, unsupported: true });
    expect(requests.map((r) => r.method)).toEqual(["GET"]);

    // 4. Startup sync does NOT clobber newer TeamHub hosts when no local change is pending.
    requests.length = 0;
    probePayload = {
      items: [],
      links_off: false,
      vpn_addresses: ["10.126.126.9"],
      manual_virtual_net_hosts: ["10.126.126.9"],
    };
    const startupKeepNewer = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "http://127.0.0.1:8080",
      hosts: ["10.126.126.1"],
      mode: "startup",
      hasPendingSync: false,
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(startupKeepNewer).toEqual({
      ok: true,
      status: 200,
      skippedPush: true,
      remoteHosts: ["10.126.126.9"],
    });
    expect(requests.map((r) => r.method)).toEqual(["GET"]);

    // 4b. Startup sync does NOT overwrite an explicit remote empty clear [] when no local change is pending.
    requests.length = 0;
    probePayload = {
      items: [],
      links_off: false,
      vpn_addresses: [],
      manual_virtual_net_hosts: [],
    };
    const startupRespectRemoteClear = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "http://127.0.0.1:8080",
      hosts: ["10.126.126.1"],
      mode: "startup",
      hasPendingSync: false,
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(startupRespectRemoteClear).toEqual({
      ok: true,
      status: 200,
      skippedPush: true,
      remoteHosts: [],
    });
    expect(requests.map((r) => r.method)).toEqual(["GET"]);

    // 5. Startup sync WITH pending explicit empty clear [] sends PATCH [] to clear non-empty TeamHub state.
    requests.length = 0;
    probePayload = {
      items: [],
      links_off: false,
      vpn_addresses: ["10.126.126.9"],
      manual_virtual_net_hosts: ["10.126.126.9"],
    };
    const startupClear = await syncManualVirtualNetHostsToTeamHub({
      serverUrl: "http://127.0.0.1:8080",
      hosts: [],
      mode: "startup",
      hasPendingSync: true,
      resolveAuthToken: () => "local-secret-token",
      fetchImpl: fetchMock,
    });
    expect(startupClear).toEqual({ ok: true, status: 200, remoteHosts: [] });
    expect(requests.map((r) => r.method)).toEqual(["GET", "PATCH"]);
    expect(requests[1]?.body).toBe(
      JSON.stringify({ manual_virtual_net_hosts: [] }),
    );
  });

  it("drops a pending startup write when a newer save wins during the capability probe", async () => {
    const serverUrl = "http://127.0.0.1:8080";
    let saved = ["10.126.126.2"];
    const methods: string[] = [];
    const result = await syncManualVirtualNetHostsToTeamHub({
      serverUrl,
      hosts: saved,
      mode: "startup",
      hasPendingSync: true,
      readConfig: () => ({
        serverUrl,
        companion: { manualVirtualNetHosts: saved },
      }),
      fetchImpl: async (_input, init) => {
        methods.push(init?.method ?? "GET");
        saved = ["10.126.126.5"];
        return Response.json({ manual_virtual_net_hosts: saved });
      },
    });
    expect(methods).toEqual(["GET"]);
    expect(result.ok).toBe(false);
  });

  it("refreshes Companion and Mesh modules on IPC update and reconciles startup sync without overwriting newer TeamHub state", async () => {
    const tmpDir = await makeTempDir();
    const configPath = path.join(tmpDir, "config.json");
    const config = new ConfigStore(configPath);
    const SERVER = "http://127.0.0.1:8080";
    config.update({
      serverUrl: SERVER,
      companion: {
        manualVirtualNetHosts: ["10.126.126.1"],
      },
    });
    const keyStore = new CompanionVaultKeyStore({
      storageDir: path.join(tmpDir, "vault"),
      downloadsDir: path.join(tmpDir, "downloads"),
      safeStorage: createMockAesSafeStorage(),
    });
    const companionRefresh = vi.fn(async () => undefined);
    const meshRefresh = vi.fn(async () => undefined);
    const syncCalls: Array<{
      hosts: readonly string[];
      mode?: string;
      hasPendingSync?: boolean;
    }> = [];
    let failExplicitSync = false;

    ipcHandlers.clear();
    const mainFrame = { origin: SERVER };
    const contents = {
      mainFrame,
      getURL: () => SERVER,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const validEvent = { sender: contents, senderFrame: mainFrame };
    const bus = new EventBus();

    const powerGuard = {
      ...stubModule("PowerGuard"),
      active: () => false,
      alwaysOn: () => false,
      setAlwaysOn: vi.fn(),
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "connected",
      state: () => "ready",
      running: () => 0,
      networkActivity: { read: vi.fn(async () => null) },
    };
    const workspaceGrants = {
      ...stubModule("WorkspaceGrants"),
      list: () => [],
      pick: async () => null,
      revoke: vi.fn(),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" }),
    };
    const windowManager = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
    };

    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        workspaceGrants,
        updater,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        windowManager,
        new DesktopIpcModule({
          defaultDisplayName: "test-host",
          companionVaultKeys: keyStore,
          mobileCompanion: {
            state: () => ({}) as never,
            runCommand: async () => ({}) as never,
            show: vi.fn(),
            refreshManualVirtualNetHosts: companionRefresh,
          },
          tailscaleMesh: {
            state: () => ({}) as never,
            runCommand: async () => ({}) as never,
            refreshManualVirtualNetHosts: meshRefresh,
          },
          syncManualVirtualNetHosts: async (hosts, req) => {
            syncCalls.push({
              hosts: [...hosts],
              mode: req?.mode,
              hasPendingSync: req?.hasPendingSync,
            });
            if (req?.mode === "startup" && !req.hasPendingSync) {
              return {
                ok: true,
                status: 200,
                skippedPush: true,
                remoteHosts: ["10.126.126.9"],
              };
            }
            if (failExplicitSync && req?.mode === "explicit") {
              return { ok: false, status: 503 };
            }
            return { ok: true, status: 200, remoteHosts: [...hosts] };
          },
        }),
      ],
      {
        config,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus,
      },
    );

    await host.start();
    try {
      // Startup reconciliation adopts newer TeamHub hosts without overwriting them.
      await vi.waitFor(() => {
        expect(config.get().companion?.manualVirtualNetHosts).toEqual([
          "10.126.126.9",
        ]);
      });
      expect(companionRefresh).toHaveBeenCalledTimes(1);
      expect(meshRefresh).toHaveBeenCalledTimes(1);

      // Explicit clear while TeamHub is down marks pendingSync=true, then reconnect flushes [].
      failExplicitSync = true;
      const invoke = async <T>(channel: string, ...args: unknown[]) =>
        (await ipcHandlers.get(channel)!(validEvent, ...args)) as T;
      await invoke(IPC.companionUpdateSettings, {
        manualVirtualNetHosts: [],
      });
      expect(config.get().companion?.manualVirtualNetHosts).toEqual([]);
      expect(config.get().companion?.manualVirtualNetHostsPendingSync).toBe(
        true,
      );
      expect(companionRefresh).toHaveBeenCalledTimes(2);
      expect(meshRefresh).toHaveBeenCalledTimes(2);

      // TeamHub comes back -> startup sync delivers pending empty clear [] and clears pendingSync.
      failExplicitSync = false;
      bus.emit("local-server.changed");
      await vi.waitFor(() => {
        expect(
          config.get().companion?.manualVirtualNetHostsPendingSync,
        ).toBeUndefined();
      });
      expect(syncCalls.at(-1)).toEqual({
        hosts: [],
        mode: "startup",
        hasPendingSync: true,
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("adopts remote manual hosts on startup when local config is undefined and discards stale startup adoption if user saves concurrently", async () => {
    const tmpDir = await makeTempDir();
    const configPath = path.join(tmpDir, "config.json");
    const config = new ConfigStore(configPath);
    const SERVER = "http://127.0.0.1:8080";
    config.update({ serverUrl: SERVER }); // companion.manualVirtualNetHosts is intentionally undefined
    const keyStore = new CompanionVaultKeyStore({
      storageDir: path.join(tmpDir, "vault"),
      downloadsDir: path.join(tmpDir, "downloads"),
      safeStorage: createMockAesSafeStorage(),
    });
    const companionRefresh = vi.fn(async () => undefined);
    const meshRefresh = vi.fn(async () => undefined);

    ipcHandlers.clear();
    const mainFrame = { origin: SERVER };
    const contents = {
      mainFrame,
      getURL: () => SERVER,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const validEvent = { sender: contents, senderFrame: mainFrame };
    const bus = new EventBus();

    const powerGuard = {
      ...stubModule("PowerGuard"),
      active: () => false,
      alwaysOn: () => false,
      setAlwaysOn: vi.fn(),
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "connected",
      state: () => "ready",
      running: () => 0,
      networkActivity: { read: vi.fn(async () => null) },
    };
    const workspaceGrants = {
      ...stubModule("WorkspaceGrants"),
      list: () => [],
      pick: async () => null,
      revoke: vi.fn(),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" }),
    };
    const windowManager = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
    };

    let startupCall = 0;
    let resolveSlowStartup:
      | ((res: {
          ok: boolean;
          status: number;
          skippedPush?: boolean;
          remoteHosts?: string[];
        }) => void)
      | undefined;

    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        workspaceGrants,
        updater,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        windowManager,
        new DesktopIpcModule({
          defaultDisplayName: "test-host",
          companionVaultKeys: keyStore,
          mobileCompanion: {
            state: () => ({}) as never,
            runCommand: async () => ({}) as never,
            show: vi.fn(),
            refreshManualVirtualNetHosts: companionRefresh,
          },
          tailscaleMesh: {
            state: () => ({}) as never,
            runCommand: async () => ({}) as never,
            refreshManualVirtualNetHosts: meshRefresh,
          },
          syncManualVirtualNetHosts: async (hosts, req) => {
            if (req?.mode === "startup" && !req.hasPendingSync) {
              startupCall += 1;
              if (startupCall === 1) {
                // First startup pass: local saved === undefined, adopt external browser host.
                return {
                  ok: true,
                  status: 200,
                  skippedPush: true,
                  remoteHosts: ["easytier.home.arpa"],
                };
              }
              if (startupCall === 2) {
                // Second pass: external browser cleared remote hosts to [].
                return {
                  ok: true,
                  status: 200,
                  skippedPush: true,
                  remoteHosts: [],
                };
              }
              // Third pass: slow startup GET races with concurrent local IPC save.
              return await new Promise((resolve) => {
                resolveSlowStartup = resolve;
              });
            }
            return { ok: true, status: 200, remoteHosts: [...hosts] };
          },
        }),
      ],
      {
        config,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus,
      },
    );

    await host.start();
    try {
      // 1. Even when saved === undefined, startup GET adopts remote hosts configured in browser.
      await vi.waitFor(() => {
        expect(config.get().companion?.manualVirtualNetHosts).toEqual([
          "easytier.home.arpa",
        ]);
      });
      expect(companionRefresh).toHaveBeenCalledTimes(1);
      expect(meshRefresh).toHaveBeenCalledTimes(1);

      // 2. When another browser clears remote hosts to [], startup adopts [] cleanly.
      bus.emit("local-server.changed");
      await vi.waitFor(() => {
        expect(config.get().companion?.manualVirtualNetHosts).toEqual([]);
      });
      expect(companionRefresh).toHaveBeenCalledTimes(2);
      expect(meshRefresh).toHaveBeenCalledTimes(2);

      // 3. Concurrent race: slow startup GET starts, user saves ["10.126.126.5"] via IPC
      // (and explicit PATCH even finishes & clears pendingSync), then stale GET resolves ->
      // stale remote ["stale.easytier.local"] MUST NOT overwrite user's saved list!
      bus.emit("local-server.changed");
      await vi.waitFor(() => {
        expect(resolveSlowStartup).toBeDefined();
      });
      const invoke = async <T>(channel: string, ...args: unknown[]) =>
        (await ipcHandlers.get(channel)!(validEvent, ...args)) as T;
      await invoke(IPC.companionUpdateSettings, {
        manualVirtualNetHosts: ["10.126.126.5"],
      });
      expect(config.get().companion?.manualVirtualNetHosts).toEqual([
        "10.126.126.5",
      ]);

      resolveSlowStartup?.({
        ok: true,
        status: 200,
        skippedPush: true,
        remoteHosts: ["stale.easytier.local"],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(config.get().companion?.manualVirtualNetHosts).toEqual([
        "10.126.126.5",
      ]);
      expect(companionRefresh).toHaveBeenCalledTimes(3);
      expect(meshRefresh).toHaveBeenCalledTimes(3);
    } finally {
      await host.stop("quit");
    }
  });
});
