// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type IntranetTunnelBridge,
  type IntranetTunnelSettings,
} from "@linger/service-kit/intranet-tunnel";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { IPC, type LingerDesktopApi } from "../shared/api.js";
import { resolveTeamHubLocalControlToken } from "./airgap-bootstrap.js";
import { registerIntranetTunnelIpc } from "./desktop-ipc-intranet-tunnel-lingerx.js";

afterEach(() => vi.unstubAllGlobals());

function register(
  owned = true,
  url = "http://127.0.0.1:8080",
  token = "test-control",
) {
  const channels = new Map<string, (...args: unknown[]) => unknown>();
  registerIntranetTunnelIpc(
    (channel, handler) => channels.set(channel, handler),
    {
      owns: async () => owned,
      serverUrl: () => url,
      token: () => token,
    },
  );
  return {
    get: () => channels.get(IPC.intranetTunnelGet)?.(),
    set: (input: unknown) => channels.get(IPC.intranetTunnelSet)?.(input),
  };
}

describe("Desktop intranet control", () => {
  it("types the preload bridge and re-reads durable host settings across IPC registration", async () => {
    expectTypeOf<
      NonNullable<LingerDesktopApi["intranetTunnel"]>
    >().toEqualTypeOf<IntranetTunnelBridge>();
    let persisted: IntranetTunnelSettings = { enabled: false, allowlist: [] };
    const request = vi.fn(async (url: URL, options: RequestInit) => {
      expect(url.href).toBe("http://127.0.0.1:8080/v0/local/intranet-tunnel");
      expect(options.redirect).toBe("error");
      expect(options.headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer test-control",
      });
      if (options.method === "PUT") {
        if (typeof options.body !== "string") throw new Error("Expected JSON");
        persisted = JSON.parse(options.body) as IntranetTunnelSettings;
      }
      return Response.json(persisted);
    });
    vi.stubGlobal("fetch", request);
    const host = register();
    expect(await host.get()).toEqual({
      ok: true,
      settings: { enabled: false, allowlist: [] },
    });
    const enabled = { enabled: true, allowlist: ["nas.local:7000"] };
    expect(
      await host.set({ ...enabled, allowlist: ["NAS.local:7000"] }),
    ).toEqual({ ok: true, settings: enabled });
    expect(await register().get()).toEqual({ ok: true, settings: enabled });
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("refuses off-host windows, credentials in URLs, and missing control credentials", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    for (const host of [
      register(false),
      register(true, "https://example.com"),
      register(true, "http://user@localhost"),
      register(true, "http://localhost", ""),
    ]) {
      expect(await host.get()).toMatchObject({ ok: false });
      expect(await host.set({ enabled: true, allowlist: [] })).toMatchObject({
        ok: false,
      });
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("validates the full policy before contacting TeamHub", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const host = register();
    for (const entry of [
      "127.0.0.1:8080",
      "example.com/path:443",
      "[::1]:80",
      "169.254.169.254:80",
      "1.1.1.1:443",
      "127.1:80",
      "host:0",
      "host:65536",
      "user@host:80",
      "host:80\n",
      "0x7f000001:80",
      "192.168.2.1:22",
      "nas.local:6379",
    ]) {
      expect(
        await host.set({ enabled: true, allowlist: [entry] }),
      ).toMatchObject({ ok: false });
    }
    for (const input of [
      { enabled: "yes" },
      { enabled: true, allowlist: null },
      { enabled: true, allowlist: Array(33).fill("nas.local:80") },
      { enabled: true, allowlist: ["NAS.local:80", "nas.local:80"] },
    ]) {
      expect(await host.set(input)).toMatchObject({ ok: false });
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("uses the active installation's secrets.env for local control", async () => {
    const home = mkdtempSync(join(tmpdir(), "tunnel-install-"));
    try {
      const seed = "0123456789abcdef".repeat(3);
      writeFileSync(
        join(home, "secrets.env"),
        "LINGER_SECRET_SEED=" + seed + "\n",
      );
      const current = resolveTeamHubLocalControlToken(home, {});
      const expected = resolveTeamHubLocalControlToken(undefined, {
        LINGER_SECRET_SEED: seed,
      });
      expect(current).toBeTruthy();
      expect(current).toBe(expected);
      const request = vi.fn(async () =>
        Response.json({ enabled: false, allowlist: [] }),
      );
      vi.stubGlobal("fetch", request);
      await register(true, "http://127.0.0.1:8080", current).get();
      expect(request).toHaveBeenCalledWith(
        expect.any(URL),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer " + expected,
          }),
        }),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it.each([
    ["INVALID_TUNNEL_TARGET", undefined, "privateOnly"],
    ["INVALID_REQUEST", undefined, "invalid"],
    ["BLOCKED_TUNNEL_PORT", undefined, "blockedPort"],
    ["INVALID_TUNNEL_TARGET", "BLOCKED_PORT", "blockedPort"],
  ] as const)(
    "surfaces structured validation failures for %s / %s",
    async (code, reason, problem) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { error: { code, reason, message: "untrusted text" } },
            { status: 400 },
          ),
        ),
      );
      expect(
        await register().set({ enabled: true, allowlist: ["nas.local:7000"] }),
      ).toEqual({ ok: false, reason: problem });
    },
  );
  it("never reports an unconfirmed write as enabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(Response.json({ enabled: true })),
    );
    const host = register();
    expect(await host.set({ enabled: true, allowlist: [] })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await host.get()).toMatchObject({ ok: false });
  });
});
