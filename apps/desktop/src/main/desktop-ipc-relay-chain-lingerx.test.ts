import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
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
import { registerRelayChainIpc } from "./desktop-ipc-relay-chain-lingerx.js";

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
  safeStorage?: SafeStorageBackend;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-chain-ipc-"));
  tempDirs.push(dir);
  const channels = new Map<string, (...args: unknown[]) => unknown>();
  registerRelayChainIpc(
    (channel, handler) => {
      channels.set(channel, handler);
    },
    {
      owns: async () => opts?.owned ?? true,
      serverUrl: () => opts?.serverUrl ?? "http://127.0.0.1:8080",
      token: () => (opts && "token" in opts ? opts.token : "host-token"),
      storageDir: () => dir,
      getSafeStorage: () => opts?.safeStorage ?? createMockSafeStorage(),
    },
  );
  return {
    dir,
    call: (channel: string, input?: unknown) =>
      channels.get(channel)?.(input) as Promise<unknown>,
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
});
