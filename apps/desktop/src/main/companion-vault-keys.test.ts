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
      target: "https://user:secret@companion.lingerx.dev/v1/vaults/v1?jwt=abc",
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
    expect(JSON.stringify(blockedEvents)).not.toMatch(/secret|vaults|jwt|abc/);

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
});
