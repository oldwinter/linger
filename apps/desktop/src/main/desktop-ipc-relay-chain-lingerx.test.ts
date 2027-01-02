import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  IPC,
  RELAY_CHAIN_IPC,
  type DesktopRelayChainApi,
  type LingerDesktopApi,
} from "../shared/api.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import {
  registerRelayChainIpc,
  rehydrateRelayChainSecrets,
} from "./desktop-ipc-relay-chain-lingerx.js";
import { withKeychainMutex } from "./desktop-ipc-relay-chain-secrets-lingerx.js";

function createMockSafeStorage(options?: {
  available?: boolean;
  backend?: string;
  leaky?: boolean;
}): SafeStorageBackend {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: vi.fn(() => options?.available ?? true),
    getSelectedStorageBackend: () => options?.backend ?? "keychain",
    encryptString: (plainText: string) => {
      if (options?.leaky) {
        return Buffer.from(plainText, "utf8");
      }
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([
        cipher.update(plainText, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, ct]);
    },
    decryptString: (encrypted: Buffer) => {
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const ct = encrypted.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}

function sampleTeamHubStatus(relays: Record<string, unknown>[] = []) {
  return {
    selection_policy: "priority",
    active_relay_id: relays[0]?.id as string | undefined,
    max_stored_relays: 8,
    max_enabled_relays: 5,
    stored_count: relays.length,
    enabled_count: relays.filter((r) => r.enabled).length,
    per_host_timeout_ms: 15_000,
    failback_cooldown_sec: 30,
    relays,
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(opts?: {
  owned?: boolean;
  serverUrl?: string;
  token?: string;
  storageDir?: string;
  safeStorage?: SafeStorageBackend;
}) {
  const dir =
    opts?.storageDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), "relay-chain-ipc-"));
  if (!opts?.storageDir) tempDirs.push(dir);
  const safeStorage = opts?.safeStorage ?? createMockSafeStorage();
  const channels = new Map<string, (...args: unknown[]) => unknown>();
  const host = {
    owns: async () => opts?.owned ?? true,
    serverUrl: () => opts?.serverUrl ?? "http://127.0.0.1:8080",
    token: () => (opts && "token" in opts ? opts.token : "host-token"),
    storageDir: () => dir,
    getSafeStorage: () => safeStorage,
  };
  const controller = registerRelayChainIpc((channel, handler) => {
    channels.set(channel, handler);
  }, host);
  return {
    dir,
    host,
    safeStorage,
    controller,
    call: (channel: string, input?: unknown) =>
      channels.get(channel)?.(input) as Promise<unknown>,
  };
}

async function startLoopbackStubServer(
  handler: http.RequestListener,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("Desktop relay-chain host-only IPC", () => {
  it("matches DesktopRelayChainApi typing on LingerDesktopApi", () => {
    expectTypeOf<
      NonNullable<LingerDesktopApi["relayChain"]>
    >().toEqualTypeOf<DesktopRelayChainApi>();
    expect(IPC.relayChainGet).toBe(RELAY_CHAIN_IPC.relayChainGet);
  });

  it("refuses off-host windows, remote server URLs, credentialed URLs, and missing tokens", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const h of [
      createHarness({ owned: false }),
      createHarness({ serverUrl: "https://remote.example.com" }),
      createHarness({ serverUrl: "http://user:pass@127.0.0.1:8080" }),
      createHarness({ token: "" }),
    ]) {
      expect(await h.call(IPC.relayChainGet)).toMatchObject({ ok: false });
      expect(
        await h.call(IPC.relayChainAdd, { url: "wss://relay.example.com" }),
      ).toMatchObject({ ok: false });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects forbidden prototype keys, unknown fields, non-TLS URLs, credentials, and bad pins before network I/O", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const h = createHarness();

    const protoPayload = JSON.parse(
      '{"url":"wss://relay.example.com","__proto__":{"polluted":true}}',
    ) as unknown;
    expect(await h.call(IPC.relayChainAdd, protoPayload)).toEqual({
      ok: false,
      reason: "invalid",
    });

    for (const bad of [
      { url: "wss://relay.example.com", extraField: true },
      { url: "http://relay.example.com" },
      { url: "ws://relay.example.com" },
      { url: "wss://user:pass@relay.example.com" },
      { url: "https://relay.example.com/path" },
      { url: "https://relay.example.com\r\n" },
    ]) {
      expect(await h.call(IPC.relayChainAdd, bad)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }

    expect(
      await h.call(IPC.relayChainAdd, {
        url: "https://203.0.113.10:8443",
        certPinSha256: "not-valid-hex",
      }),
    ).toEqual({ ok: false, reason: "relay_pin_invalid" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("encrypts auth tokens in OS keychain only and never writes plaintext to JSON or returns tokens", async () => {
    const secretToken = "super-secret-relay-bearer-token-999";
    const pin = "ab".repeat(32);
    const fetchSpy = vi.fn(async (_url: URL, init: RequestInit) => {
      if (typeof init.body !== "string") {
        throw new Error("Expected JSON string body");
      }
      const body = JSON.parse(init.body) as Record<string, unknown>;
      expect(body.action).toBe("add");
      expect(body.cert_pin_sha256).toBe(pin);
      return Response.json(
        sampleTeamHubStatus([
          {
            id: body.id,
            label: "Home IP",
            url: "https://203.0.113.10:8443",
            enabled: true,
            priority: 0,
            bare_ip: true,
            pinned: true,
            cert_pin_sha256: pin,
            has_auth_token: true,
            active: true,
            connected: true,
            health: "healthy",
            rtt_ms: 24,
          },
        ]),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    const h = createHarness();
    const colonPin = pin.match(/.{2}/g)!.join(":").toUpperCase();
    const result = await h.call(IPC.relayChainAdd, {
      id: "relay_home",
      label: "Home IP",
      url: "https://203.0.113.10:8443",
      enabled: true,
      certPinSha256: colonPin,
      authToken: secretToken,
    });

    expect(result).toMatchObject({
      ok: true,
      snapshot: {
        storedCount: 1,
        enabledCount: 1,
        relays: [
          {
            id: "relay_home",
            bareIp: true,
            pinned: true,
            hasAuthToken: true,
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain(secretToken);

    const sidecarPath = path.join(h.dir, "relay-chain-config.json");
    const secretsPath = path.join(h.dir, "relay-chain-secrets.enc");
    const sidecarRaw = fs.readFileSync(sidecarPath, "utf8");
    const secretsRaw = fs.readFileSync(secretsPath, "utf8");
    expect(sidecarRaw).not.toContain(secretToken);
    expect(secretsRaw).not.toContain(secretToken);
    expect(fs.statSync(sidecarPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(secretsPath).mode & 0o777).toBe(0o600);
  });

  it("refuses basic_text, unavailable, or leaky safeStorage without writing plaintext secrets", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    for (const safeStorage of [
      createMockSafeStorage({ available: false }),
      createMockSafeStorage({ backend: "basic_text" }),
      createMockSafeStorage({ leaky: true }),
    ]) {
      const h = createHarness({ safeStorage });
      const res = await h.call(IPC.relayChainAdd, {
        url: "wss://relay.example.com",
        authToken: "never-write-plaintext-token",
      });
      expect(res).toEqual({ ok: false, reason: "keychain_unavailable" });
      expect(fs.existsSync(path.join(h.dir, "relay-chain-secrets.enc"))).toBe(
        false,
      );
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("surfaces 409 capacity errors and handles in-place endpoint updates & probes", async () => {
    const pin = "cd".repeat(32);
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "relay_limit_exceeded", message: "max 8" } },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "enabled_relay_limit_exceeded", message: "max 5" } },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          sampleTeamHubStatus([
            {
              id: "relay_1",
              label: "Primary",
              url: "https://203.0.113.88:9443",
              enabled: true,
              priority: 0,
              bare_ip: true,
              pinned: true,
              cert_pin_sha256: pin,
              has_auth_token: true,
              active: true,
              connected: true,
              health: "healthy",
              rtt_ms: 19,
            },
          ]),
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          sampleTeamHubStatus([
            {
              id: "relay_1",
              label: "Primary",
              url: "https://203.0.113.88:9443",
              enabled: true,
              priority: 0,
              bare_ip: true,
              pinned: true,
              cert_pin_sha256: pin,
              has_auth_token: true,
              active: true,
              connected: true,
              health: "healthy",
              rtt_ms: 17,
            },
          ]),
        ),
      );
    vi.stubGlobal("fetch", fetchSpy);

    const h = createHarness();
    expect(
      await h.call(IPC.relayChainAdd, { url: "wss://n9.example.com" }),
    ).toEqual({ ok: false, reason: "relay_limit_exceeded" });

    expect(
      await h.call(IPC.relayChainSetEnabled, { id: "relay_6", enabled: true }),
    ).toEqual({ ok: false, reason: "enabled_relay_limit_exceeded" });

    const updated = await h.call(IPC.relayChainUpdateEndpoint, {
      id: "relay_1",
      url: "https://203.0.113.88:9443",
      certPinSha256: pin,
    });
    expect(updated).toMatchObject({
      ok: true,
      snapshot: {
        relays: [{ id: "relay_1", url: "https://203.0.113.88:9443" }],
      },
    });

    const probed = await h.call(IPC.relayChainProbe);
    expect(probed).toMatchObject({
      ok: true,
      snapshot: { relays: [{ id: "relay_1", rttMs: 17 }] },
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      new URL("http://127.0.0.1:8080/v0/local/relay-chain/probe"),
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
  });

  it("rejects trailing-dot IPv4 endpoints before network I/O (P1-6)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const h = createHarness();
    expect(
      await h.call(IPC.relayChainAdd, { url: "https://203.0.113.10.:8443" }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(
      await h.call(IPC.relayChainUpdateEndpoint, {
        id: "r1",
        url: "https://127.0.0.1.:8443",
      }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rehydrates persisted keychain auth tokens into TeamHub on startup and lazily after restart (P1-2)", async () => {
    const persistedRelays: {
      id: string;
      url: string;
      hasTokenOnDisk: boolean;
    }[] = [];
    let runtimeSecrets = new Map<string, string>();
    const stub = await startLoopbackStubServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw
          ? (JSON.parse(raw) as Record<string, unknown>)
          : ({} as Record<string, unknown>);
        if (req.method === "PUT" && body.action === "add") {
          const id = String(body.id);
          const tok =
            typeof body.auth_token === "string" ? body.auth_token : "";
          persistedRelays.push({
            id,
            url: String(body.url),
            hasTokenOnDisk: Boolean(tok),
          });
          if (tok) runtimeSecrets.set(id, tok);
        } else if (
          req.method === "PUT" &&
          body.action === "rehydrate_secrets"
        ) {
          const map = body.secrets as Record<string, string>;
          for (const [k, v] of Object.entries(map)) {
            runtimeSecrets.set(k, v);
          }
        }
        const status = sampleTeamHubStatus(
          persistedRelays.map((entry, idx) => {
            const hasRuntime = runtimeSecrets.has(entry.id);
            return {
              id: entry.id,
              label: entry.id,
              url: entry.url,
              enabled: true,
              priority: idx,
              bare_ip: false,
              pinned: false,
              has_auth_token: hasRuntime,
              ...(entry.hasTokenOnDisk && !hasRuntime
                ? { auth_token_needs_reentry: true }
                : {}),
              active: idx === 0,
              connected: true,
              health: hasRuntime ? "healthy" : "degraded",
              rtt_ms: 14,
            };
          }),
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(status));
      });
    });

    try {
      const h = createHarness({ serverUrl: stub.url });
      const added = await h.call(IPC.relayChainAdd, {
        id: "r_a",
        url: "wss://relay-a.example.com",
        authToken: "SECRET_TOKEN_RELAY_A",
      });
      expect(added).toMatchObject({ ok: true });
      expect(runtimeSecrets.get("r_a")).toBe("SECRET_TOKEN_RELAY_A");

      // Simulate TeamHub restart dropping in-memory runtimeSecrets.
      runtimeSecrets = new Map<string, string>();
      const hydrated = await rehydrateRelayChainSecrets(h.host);
      expect(hydrated).toMatchObject({ ok: true, hydratedCount: 1 });
      expect(runtimeSecrets.get("r_a")).toBe("SECRET_TOKEN_RELAY_A");

      // Simulate a second restart while Desktop stays running -> lazy rehydration on relayChainGet.
      runtimeSecrets = new Map<string, string>();
      const fetched = await h.call(IPC.relayChainGet);
      expect(fetched).toMatchObject({
        ok: true,
        snapshot: { relays: [{ id: "r_a", hasAuthToken: true }] },
      });
      expect(runtimeSecrets.get("r_a")).toBe("SECRET_TOKEN_RELAY_A");

      // Simulate a third restart -> lazy rehydration on relayChainProbe.
      runtimeSecrets = new Map<string, string>();
      const probed = await h.call(IPC.relayChainProbe);
      expect(probed).toMatchObject({
        ok: true,
        snapshot: {
          relays: [{ id: "r_a", hasAuthToken: true, health: "healthy" }],
        },
      });
      expect(runtimeSecrets.get("r_a")).toBe("SECRET_TOKEN_RELAY_A");
    } finally {
      await stub.close();
    }
  });

  it("serializes 5 concurrent relay-chain.add calls so all 5 AES-256-GCM keychain tokens survive (P1-4)", async () => {
    const relays: Record<string, unknown>[] = [];
    const stub = await startLoopbackStubServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ) as Record<string, unknown>;
        // ratchet-ok: real 15ms loopback server latency to exercise concurrent keychain RMW race
        setTimeout(() => {
          relays.push({
            id: body.id,
            label: String(body.id),
            url: String(body.url),
            enabled: true,
            priority: relays.length,
            bare_ip: false,
            pinned: false,
            has_auth_token: true,
            active: relays.length === 0,
            connected: true,
            health: "healthy",
            rtt_ms: 15,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(sampleTeamHubStatus(relays)));
        }, 15);
      });
    });

    try {
      const h = createHarness({ serverUrl: stub.url });
      const results = await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          h.call(IPC.relayChainAdd, {
            id: `r_${i}`,
            url: `wss://relay-${i}.example.com`,
            authToken: `TOKEN_SECRET_${i}`,
          }),
        ),
      );
      for (const res of results) {
        expect(res).toMatchObject({ ok: true });
      }
      const rawEnvelope = JSON.parse(
        fs.readFileSync(path.join(h.dir, "relay-chain-secrets.enc"), "utf8"),
      ) as { ciphertextBase64: string };
      const decrypted = JSON.parse(
        h.safeStorage.decryptString(
          Buffer.from(rawEnvelope.ciphertextBase64, "base64"),
        ),
      ) as Record<string, string>;
      expect(Object.keys(decrypted).sort()).toEqual([
        "r_1",
        "r_2",
        "r_3",
        "r_4",
        "r_5",
      ]);
      for (const i of [1, 2, 3, 4, 5]) {
        expect(decrypted[`r_${i}`]).toBe(`TOKEN_SECRET_${i}`);
      }

      // Verify a throwing operation inside withKeychainMutex never poisons later ops.
      await expect(
        withKeychainMutex(h.dir, async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await withKeychainMutex(h.dir, async () => "ok")).toBe("ok");
    } finally {
      await stub.close();
    }
  });

  it("enforces POSIX FIFO, symlink, hardlink, symlink-parent, corrupt JSON, decrypt throw, and chmod 0500 confinement without leaking host paths (P1-5)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const assertSanitizedFailure = (result: unknown, forbiddenPath: string) => {
      expect(result).toEqual({ ok: false, reason: "keychain_unavailable" });
      expect(JSON.stringify(result)).not.toContain(forbiddenPath);
    };

    // 1. Corrupted JSON in relay-chain-secrets.enc
    {
      const h = createHarness();
      fs.writeFileSync(
        path.join(h.dir, "relay-chain-secrets.enc"),
        "{not-valid-json",
        { mode: 0o600 },
      );
      assertSanitizedFailure(
        await h.call(IPC.relayChainAdd, {
          url: "wss://corrupt.example.com",
          authToken: "tok-1",
        }),
        h.dir,
      );
      assertSanitizedFailure(await rehydrateRelayChainSecrets(h.host), h.dir);
    }

    // 2. decryptString throwing an error containing host path
    {
      const base = createMockSafeStorage();
      const throwingStorage: SafeStorageBackend = {
        ...base,
        decryptString: () => {
          throw new Error("keychain failed at /Users/secret/host/path");
        },
      };
      const h = createHarness({ safeStorage: throwingStorage });
      const encrypted = base.encryptString(JSON.stringify({ r_1: "tok" }));
      fs.writeFileSync(
        path.join(h.dir, "relay-chain-secrets.enc"),
        JSON.stringify({
          version: 1,
          encoding: "electron-safe-storage-v1",
          ciphertextBase64: encrypted.toString("base64"),
          updatedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      assertSanitizedFailure(
        await h.call(IPC.relayChainAdd, {
          url: "wss://decrypt-fail.example.com",
          authToken: "tok-2",
        }),
        "/Users/secret",
      );
      assertSanitizedFailure(
        await rehydrateRelayChainSecrets(h.host),
        "/Users/secret",
      );
    }

    if (process.platform !== "win32") {
      // 3. Real POSIX FIFO (mkfifo): must fail fast (< 200ms) with zero hang.
      {
        const h = createHarness();
        const fifoPath = path.join(h.dir, "relay-chain-secrets.enc");
        execFileSync("mkfifo", [fifoPath]);
        const raced = await Promise.race([
          h.call(IPC.relayChainAdd, {
            url: "wss://fifo.example.com",
            authToken: "tok-fifo",
          }),
          new Promise<string>((resolve) => {
            // ratchet-ok: real POSIX FIFO non-blocking fast-fail upper bound
            setTimeout(() => resolve("HUNG"), 200);
          }),
        ]);
        expect(raced).not.toBe("HUNG");
        assertSanitizedFailure(raced, h.dir);
      }

      // 4. Real symlink file at relay-chain-secrets.enc
      {
        const h = createHarness();
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "relay-out-"));
        tempDirs.push(outside);
        const outsideFile = path.join(outside, "target.enc");
        fs.writeFileSync(outsideFile, "untouched", { mode: 0o600 });
        fs.symlinkSync(
          outsideFile,
          path.join(h.dir, "relay-chain-secrets.enc"),
        );
        assertSanitizedFailure(
          await h.call(IPC.relayChainAdd, {
            url: "wss://symlink.example.com",
            authToken: "tok-sym",
          }),
          h.dir,
        );
        expect(fs.readFileSync(outsideFile, "utf8")).toBe("untouched");
      }

      // 5. Real hardlink (nlink=2) at relay-chain-secrets.enc
      {
        const h = createHarness();
        const linked = path.join(h.dir, "linked-other.enc");
        fs.writeFileSync(linked, "hardlinked-sentinel", { mode: 0o600 });
        fs.linkSync(linked, path.join(h.dir, "relay-chain-secrets.enc"));
        assertSanitizedFailure(
          await h.call(IPC.relayChainAdd, {
            url: "wss://hardlink.example.com",
            authToken: "tok-hl",
          }),
          h.dir,
        );
        expect(fs.readFileSync(linked, "utf8")).toBe("hardlinked-sentinel");
      }

      // 6. Real symlink parent directory -> 0 outside writes
      {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-symbase-"));
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "relay-symout-"));
        tempDirs.push(base, outside);
        const symDir = path.join(base, "sym-storage");
        fs.symlinkSync(outside, symDir);
        const h = createHarness({ storageDir: symDir });
        assertSanitizedFailure(
          await h.call(IPC.relayChainAdd, {
            url: "wss://symdir.example.com",
            authToken: "tok-symdir",
          }),
          symDir,
        );
        expect(fs.readdirSync(outside)).toEqual([]);
      }

      // 7. Read-only chmod 0500 directory -> sanitized keychain_unavailable, 0 leaked host paths
      {
        const h = createHarness();
        fs.chmodSync(h.dir, 0o500);
        try {
          assertSanitizedFailure(
            await h.call(IPC.relayChainAdd, {
              url: "wss://ro-dir.example.com",
              authToken: "tok-ro",
            }),
            h.dir,
          );
        } finally {
          fs.chmodSync(h.dir, 0o700);
        }
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
