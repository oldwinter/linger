import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import {
  CREDENTIAL_VAULT_KEY_FILENAME,
  CredentialVaultBridge,
  CredentialVaultKeyring,
} from "./credential-vault.js";
import { registerCredentialVaultIpcHandlers } from "./desktop-ipc-credential-vault.js";
import { excludedFromDiagnostics } from "./diagnostics.js";

function createAesMockSafeStorage(options?: {
  available?: boolean;
  backend?: string;
}): SafeStorageBackend & {
  readonly isEncryptionAvailable: ReturnType<typeof vi.fn>;
} {
  const key = randomBytes(32);
  const available = options?.available ?? true;
  const backend = options?.backend ?? "keychain";
  const isEncryptionAvailable = vi.fn(() => available);
  return {
    isEncryptionAvailable,
    getSelectedStorageBackend: () => backend,
    encryptString: (plain: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decryptString: (blob: Buffer) => {
      const iv = blob.subarray(0, 12);
      const tag = blob.subarray(12, 28);
      const enc = blob.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-cred-vault-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("CredentialVaultKeyring", () => {
  it("seals and unseals a 32-byte AES master key with 0o600 permissions and no plaintext on disk", async () => {
    const dir = await makeTempDir();
    const safeStorage = createAesMockSafeStorage();
    const keyring = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage,
      platform: "darwin",
    });

    const first = await keyring.loadOrCreateKey();
    expect(first.ok).toBe(true);
    expect(first.backend).toBe("safe_storage");
    expect(first.key?.byteLength).toBe(32);

    const keyCopy = Buffer.from(first.key!);
    const keyBase64 = keyCopy.toString("base64");
    first.key!.fill(0);

    const diskContent = await fs.readFile(
      path.join(dir, CREDENTIAL_VAULT_KEY_FILENAME),
      "utf8",
    );
    expect(diskContent).not.toContain(keyBase64);
    expect(diskContent).toContain("electron-safe-storage-v1");
    if (process.platform !== "win32") {
      const stat = await fs.stat(path.join(dir, CREDENTIAL_VAULT_KEY_FILENAME));
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const second = await keyring.loadOrCreateKey();
    expect(second.ok).toBe(true);
    expect(second.key?.equals(keyCopy)).toBe(true);
    second.key?.fill(0);
    keyCopy.fill(0);
  });

  it("never probes macOS Keychain passively during passiveStatus (#1393)", async () => {
    const dir = await makeTempDir();
    const safeStorage = createAesMockSafeStorage();
    const keyring = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage,
      platform: "darwin",
    });

    const st = await keyring.passiveStatus();
    expect(st.safeStorageAvailable).toBe(true);
    expect(st.hasSealedKey).toBe(false);
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
  });

  it("refuses Linux basic_text fallback and leaky plaintext safeStorage implementations", async () => {
    const dir = await makeTempDir();
    const basicTextStorage = createAesMockSafeStorage({
      backend: "basic_text",
    });
    const keyringBasic = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage: basicTextStorage,
      platform: "linux",
    });
    const resBasic = await keyringBasic.loadOrCreateKey();
    expect(resBasic.ok).toBe(false);
    expect(resBasic.backend).toBe("unavailable");
    expect(resBasic.degradedReason).toMatch(/basic_text/i);

    const leakyStorage: SafeStorageBackend = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, "utf8"),
      decryptString: (buf) => buf.toString("utf8"),
    };
    const keyringLeaky = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage: leakyStorage,
      platform: "darwin",
    });
    const resLeaky = await keyringLeaky.loadOrCreateKey();
    expect(resLeaky.ok).toBe(false);
    expect(resLeaky.degradedReason).toMatch(/unencrypted/i);
  });
});

describe("CredentialVaultBridge & IPC guards", () => {
  it("unlocks daemon with safeStorage key, zeroes the key buffer, and forwards CRUD/secure-fill without logging secrets", async () => {
    const dir = await makeTempDir();
    const safeStorage = createAesMockSafeStorage();
    const keyring = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage,
      platform: "darwin",
    });
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const logs: unknown[] = [];

    const requestDaemon = vi.fn(
      async (method: string, reqPath: string, body?: unknown) => {
        calls.push({ method, path: reqPath, body });
        if (reqPath === "/credential-vault/status") {
          return {
            status: 200,
            body: {
              available: true,
              storage_backend: "safe_storage",
              locked: false,
              entry_count: 1,
            },
          };
        }
        if (reqPath === "/credential-vault/unlock") {
          return { status: 200, body: { available: true, locked: false } };
        }
        if (reqPath === "/credential-vault/entries" && method === "POST") {
          return {
            status: 200,
            body: {
              vault_ref: "vault_erp_prod",
              kind: "login",
              title: "ERP Prod",
              domains: ["erp.acme.com"],
              allow_agent_read: false,
              available_fields: ["username", "password"],
              created_at: "2026-12-14T00:00:00Z",
              updated_at: "2026-12-14T00:00:00Z",
            },
          };
        }
        if (reqPath === "/credential-vault/secure-fill") {
          return {
            status: 200,
            body: { status: "filled", saved_vault_ref: "vault_erp_prod" },
          };
        }
        if (reqPath === "/credential-vault/clear") {
          return { status: 200, body: { ok: true, removed_count: 1 } };
        }
        return { status: 200, body: { items: [] } };
      },
    );

    const log = {
      info: vi.fn((...args: unknown[]) => logs.push(args)),
      warn: vi.fn((...args: unknown[]) => logs.push(args)),
      error: vi.fn((...args: unknown[]) => logs.push(args)),
      debug: vi.fn((...args: unknown[]) => logs.push(args)),
    } as unknown as import("./log.js").Logger;

    const bridge = new CredentialVaultBridge({ keyring, requestDaemon, log });

    const status = await bridge.status();
    expect(status.available).toBe(true);
    expect(status.storageBackend).toBe("safe_storage");
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();

    const saved = await bridge.save({
      kind: "login",
      title: "ERP Prod",
      domains: ["erp.acme.com"],
      username: "alice@acme.com",
      password: "UltraSecretVaultPassword!77",
    });
    expect(saved.vault_ref).toBe("vault_erp_prod");
    expect(calls.some((c) => c.path === "/credential-vault/unlock")).toBe(true);

    const fillRes = await bridge.submitSecureForm({
      decision_id: "decision_1",
      target_domain: "erp.acme.com",
      fields: [
        {
          id: "password",
          field_type: "password",
          value: "OneTimeSecretPassword!88",
        },
      ],
      save_to_vault: false,
    });
    expect(fillRes.status).toBe("filled");

    const cleared = await bridge.clearAll();
    expect(cleared).toEqual({ ok: true, removedCount: 1 });
    await expect(
      fs.stat(path.join(dir, CREDENTIAL_VAULT_KEY_FILENAME)),
    ).rejects.toThrow();

    // No secret values or master key base64 may ever appear in logs.
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain("UltraSecretVaultPassword!77");
    expect(serializedLogs).not.toContain("OneTimeSecretPassword!88");
  });

  it("refuses Linux basic_text safeStorage without falling back to daemon privatefs (#1546)", async () => {
    const dir = await makeTempDir();
    const basicTextStorage = createAesMockSafeStorage({
      backend: "basic_text",
    });
    const keyring = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage: basicTextStorage,
      platform: "linux",
    });

    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (reqPath === "/credential-vault/status") {
        return {
          status: 200,
          body: {
            available: true,
            storage_backend: "privatefs",
            locked: false,
            entry_count: 0,
          },
        };
      }
      throw new Error(`unexpected daemon call: ${method} ${reqPath}`);
    });

    const bridge = new CredentialVaultBridge({ keyring, requestDaemon });
    const status = await bridge.status();
    expect(status.available).toBe(false);
    expect(status.storageBackend).toBe("unavailable");
    expect(status.degradedReason).toMatch(/basic_text/i);

    await expect(
      bridge.save({
        kind: "login",
        title: "ERP Prod",
        domains: ["erp.acme.com"],
        username: "alice",
        password: "MustNeverPersistUnderBasicText!",
      }),
    ).rejects.toThrow(/basic_text/i);
    // Must never send POST /credential-vault/entries or /unlock when safeStorage refuses.
    expect(
      requestDaemon.mock.calls.some(
        ([method, p]) =>
          method === "POST" &&
          (p === "/credential-vault/entries" ||
            p === "/credential-vault/unlock"),
      ),
    ).toBe(false);
  });

  it("automatically re-unlocks and retries once when daemon restarts and returns 423 VAULT_LOCKED (#1546)", async () => {
    const dir = await makeTempDir();
    const safeStorage = createAesMockSafeStorage();
    const keyring = new CredentialVaultKeyring({
      storageDir: dir,
      safeStorage,
      platform: "darwin",
    });

    let daemonLocked = true;
    let unlockCount = 0;
    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (reqPath === "/credential-vault/unlock" && method === "POST") {
        unlockCount += 1;
        daemonLocked = false;
        return { status: 200, body: { available: true, locked: false } };
      }
      if (daemonLocked) {
        return {
          status: 423,
          body: {
            error: {
              code: "VAULT_LOCKED",
              message: "Local credential vault is locked",
            },
          },
        };
      }
      if (reqPath === "/credential-vault/entries" && method === "POST") {
        return {
          status: 200,
          body: {
            vault_ref: "vault_erp_prod",
            kind: "login",
            title: "ERP Prod",
            domains: ["erp.acme.com"],
            allow_agent_read: false,
            available_fields: ["username", "password"],
            created_at: "2026-12-15T00:00:00Z",
            updated_at: "2026-12-15T00:00:00Z",
          },
        };
      }
      if (reqPath === "/credential-vault/entries/reveal" && method === "POST") {
        return {
          status: 200,
          body: {
            vault_ref: "vault_erp_prod",
            kind: "login",
            username: "alice",
            password: "RecoveredPassword!1",
          },
        };
      }
      return { status: 200, body: { ok: true } };
    });

    const bridge = new CredentialVaultBridge({ keyring, requestDaemon });

    // First save unlocks the daemon once.
    await bridge.save({
      kind: "login",
      title: "ERP Prod",
      domains: ["erp.acme.com"],
      username: "alice",
      password: "RecoveredPassword!1",
    });
    expect(unlockCount).toBe(1);

    // Simulate local-daemon restart wiping in-memory master key.
    daemonLocked = true;

    // Next reveal hits 423 VAULT_LOCKED, resets #daemonUnlocked, re-unlocks, and succeeds.
    const revealed = await bridge.reveal("vault_erp_prod");
    expect(revealed.password).toBe("RecoveredPassword!1");
    expect(unlockCount).toBe(2);
  });

  it("enforces strict Zod validation on IPC handlers and rejects unknown keys or invalid vault_ref", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const stubVault = {
      status: vi.fn(),
      list: vi.fn(),
      save: vi.fn(),
      reveal: vi.fn(),
      delete: vi.fn(),
      clearAll: vi.fn(),
      submitSecureForm: vi.fn(),
    };
    registerCredentialVaultIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      stubVault,
    );

    const revealHandler = handlers.get(IPC.credentialVaultReveal)!;
    expect(() => revealHandler("not_a_vault_ref")).toThrow();
    expect(() => revealHandler("vault_valid_1")).not.toThrow();

    const saveHandler = handlers.get(IPC.credentialVaultSave)!;
    expect(() =>
      saveHandler({
        kind: "login",
        title: "Test",
        domains: ["erp.acme.com"],
        smuggled_extra_key: "nope",
      }),
    ).toThrow();

    const submitHandler = handlers.get(IPC.credentialVaultSubmitSecureForm)!;
    expect(() =>
      submitHandler({
        target_domain: "erp.acme.com",
        save_to_vault: false,
        extra_field: true,
      }),
    ).toThrow();
  });

  it("excludes all Local Credential Vault key and ciphertext files from diagnostics", () => {
    expect(
      excludedFromDiagnostics("/Users/me/Linger/credential-vault.key"),
    ).toBe(true);
    expect(
      excludedFromDiagnostics("/Users/me/Linger/credential-vault.enc"),
    ).toBe(true);
    expect(
      excludedFromDiagnostics("/Users/me/Linger/credential-vault.meta.json"),
    ).toBe(true);
    expect(
      excludedFromDiagnostics("/Users/me/Linger/credential-vault.fallback.key"),
    ).toBe(true);
  });
});
