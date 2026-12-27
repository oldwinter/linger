import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  AIRGAP_REASON_BLOCKED,
  AirgapBlockLedger,
  AirgapBlockedError,
  createAirgapFetch,
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
  sanitizeAirgapTarget,
} from "./airgap.js";
import {
  isLoopbackIpAddress,
  isStrictLoopbackHost,
  isStrictLoopbackUrl,
  validateLoopbackHostSyntax,
} from "./netaddr.js";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
  writeAirgapStateFileAtomicSync,
} from "./node/airgap-state.js";

describe("@linger/service-kit/airgap & strict loopback parity", () => {
  it("allows only strict canonical loopback hosts", () => {
    const allowed = [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "127.0.0.1",
      "127.42.0.1",
      "::1",
      "[::1]",
    ];
    for (const host of allowed) {
      expect(isStrictLoopbackHost(host), host).toBe(true);
      expect(validateLoopbackHostSyntax(host), host).toBeUndefined();
    }
  });

  it("keeps Slack Socket Mode activity limited to exact official hosts", () => {
    expect(sanitizeAirgapTarget("wss://wss-primary.slack.com/socket")).toBe(
      "wss-primary.slack.com",
    );
    expect(sanitizeAirgapTarget("wss://wss-backup.slack.com/socket")).toBe(
      "wss-backup.slack.com",
    );
    expect(sanitizeAirgapTarget("wss://wss-evil.slack.com/socket")).toBe("…");
  });

  it("keeps DingTalk activity limited to exact official hosts", () => {
    expect(
      sanitizeAirgapTarget("https://api.dingtalk.com/v1.0/oauth2/accessToken"),
    ).toBe("api.dingtalk.com");
    expect(sanitizeAirgapTarget("https://oapi.dingtalk.com/robot/send")).toBe(
      "oapi.dingtalk.com",
    );
    expect(
      sanitizeAirgapTarget("wss://wss-open-connection.dingtalk.com/stream"),
    ).toBe("wss-open-connection.dingtalk.com");
    expect(
      sanitizeAirgapTarget("https://tenant.api.dingtalk.com/v1.0/file"),
    ).toBe("…");
  });

  it("rejects adversarial non-loopback, subdomain, non-canonical, and IPv6 variants", () => {
    const blocked = [
      "",
      "127.0.0.1.evil.com",
      "localhost.evil.com",
      "api.localhost",
      "localhost..",
      "[localhost]",
      "127.0.0.1.",
      "0177.0.0.1",
      "0x7f000001",
      "2130706433",
      "127.1",
      "0.0.0.0",
      "::",
      "::1%lo0",
      "::ffff:127.0.0.1",
      "::ffff:8.8.8.8",
      "192.168.1.1",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "api.openai.com",
    ];
    for (const host of blocked) {
      expect(isStrictLoopbackHost(host), host).toBe(false);
    }

    expect(isLoopbackIpAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackIpAddress("::1")).toBe(true);
    expect(isLoopbackIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIpAddress("::1%lo0")).toBe(false);
    expect(isLoopbackIpAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackIpAddress("192.168.1.1")).toBe(false);
  });

  it("rejects non-canonical numeric URLs before WHATWG URL normalization", () => {
    expect(isStrictLoopbackUrl("http://127.0.0.1:11434/v1/models")).toBe(true);
    expect(isStrictLoopbackUrl("http://localhost:3000/api")).toBe(true);
    expect(isStrictLoopbackUrl("ws://[::1]:48210/ws")).toBe(true);

    expect(isStrictLoopbackUrl("http://0177.0.0.1:8080/")).toBe(false);
    expect(isStrictLoopbackUrl("http://0x7f000001:8080/")).toBe(false);
    expect(isStrictLoopbackUrl("http://2130706433:8080/")).toBe(false);
    expect(isStrictLoopbackUrl("http://127.1:8080/")).toBe(false);
    expect(isStrictLoopbackUrl("https://127.0.0.1.evil.com/")).toBe(false);
    expect(isStrictLoopbackUrl("http://[::ffff:127.0.0.1]:8080/")).toBe(false);
    expect(isStrictLoopbackUrl("file:///etc/passwd")).toBe(false);

    expect(
      isAirgapPermittedUrl("app://hud-island/", {
        allowRendererLocalSchemes: true,
      }),
    ).toBe(true);
    expect(
      isAirgapPermittedUrl("https://api.anthropic.com/v1/messages", {
        allowRendererLocalSchemes: true,
      }),
    ).toBe(false);
    // Windows UNC file://host/share must be rejected even when allowFileScheme is true.
    expect(
      isAirgapPermittedUrl("file:///Users/demo/notes.md", {
        allowFileScheme: true,
      }),
    ).toBe(true);
    expect(
      isAirgapPermittedUrl("file://evil.example/share/leak.txt", {
        allowFileScheme: true,
      }),
    ).toBe(false);
    expect(
      isAirgapPermittedUrl("file://192.168.1.50/share/leak.txt", {
        allowFileScheme: true,
      }),
    ).toBe(false);
    expect(
      isAirgapPermittedUrl("file:////evil.example/share", {
        allowFileScheme: true,
      }),
    ).toBe(false);
  });

  it("fails closed when an existing airgap-state.json is corrupt or truncated", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { readAirgapStateFileSync } = await import("./node/airgap-state.js");

    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-corrupt-"),
    );
    try {
      const stateFile = path.join(dir, "airgap-state.json");
      expect(readAirgapStateFileSync(stateFile)).toBeUndefined();

      fs.writeFileSync(stateFile, "{corrupt", "utf8");
      const parsed = readAirgapStateFileSync(stateFile);
      expect(parsed?.enabled).toBe(true);
      expect(parsed?.source).toBe("corrupt_state_fail_closed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks non-loopback fetch with zero upstream invocations and records blocked_by_airgap", async () => {
    const baseFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const ledger = new AirgapBlockLedger();
    let enabled = true;
    const guardedFetch = createAirgapFetch(baseFetch, {
      isEnabled: () => enabled,
      source: "update",
      kind: "metadata",
      ledger,
    });

    await expect(
      guardedFetch("https://api.github.com/repos/oldwinter/linger/releases"),
    ).rejects.toBeInstanceOf(AirgapBlockedError);
    expect(baseFetch).not.toHaveBeenCalled();
    expect(ledger.count).toBe(1);
    const [event] = ledger.snapshot();
    expect(event).toMatchObject({
      source: "update",
      kind: "metadata",
      target: "api.github.com",
      boundary: "blocked",
      state: "blocked",
      reason: AIRGAP_REASON_BLOCKED,
      sent: 0,
      received: 0,
    });

    // Loopback target succeeds while Air-Gapped Mode is on.
    const localResp = await guardedFetch("http://127.0.0.1:11434/v1/models");
    expect(localResp.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Turning Air-Gapped Mode off restores remote fetch immediately.
    enabled = false;
    const remoteResp = await guardedFetch("https://api.github.com/");
    expect(remoteResp.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(2);
  });

  it("reads and writes airgap-state.json atomically and sanitizes unknown hosts", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-airgap-state-"));
    try {
      const file = airgapStatePathForHome(dir)!;
      expect(readAirgapStateFileSync(file)).toBeUndefined();
      writeAirgapStateFileAtomicSync(file, {
        version: 1,
        enabled: true,
        updatedAt: "2026-12-13T10:00:00Z",
        source: "tray",
      });
      expect(readAirgapStateFileSync(file)).toEqual({
        version: 1,
        enabled: true,
        updatedAt: "2026-12-13T10:00:00Z",
        source: "tray",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(isAirgapEnvEnabled({ LINGER_AIRGAP_MODE: "1" })).toBe(true);
    expect(isAirgapEnvEnabled({ LINGER_AIRGAP_MODE: "0" })).toBe(false);
    expect(sanitizeAirgapTarget("https://secret-tenant.example.com/a")).toBe(
      "…",
    );
    expect(sanitizeAirgapTarget("https://api.openai.com/v1/models")).toBe(
      "api.openai.com",
    );
    expect(sanitizeAirgapTarget("https://discord.com/api/v10/users/@me")).toBe(
      "discord.com",
    );
    expect(
      sanitizeAirgapTarget("wss://gateway-us-east1-b.discord.gg/?v=10"),
    ).toBe("gateway-us-east1-b.discord.gg");
    expect(
      sanitizeAirgapTarget("wss://us-east1-b.gateway.discord.gg/?v=10"),
    ).toBe("us-east1-b.gateway.discord.gg");
    expect(sanitizeAirgapTarget("https://cdn.discordapp.com/a/b.png")).toBe(
      "cdn.discordapp.com",
    );
    expect(sanitizeAirgapTarget("https://media.discordapp.net/a/b.png")).toBe(
      "media.discordapp.net",
    );
    expect(sanitizeAirgapTarget("wss://discord.gg.evil.com/?v=10")).toBe("…");
    expect(sanitizeAirgapTarget("wss://a.b.discord.gg/?v=10")).toBe("…");
    expect(
      sanitizeAirgapTarget(
        "https://ilinkai.weixin.qq.com/ilink/bot/getupdates",
      ),
    ).toBe("ilinkai.weixin.qq.com");
    expect(
      sanitizeAirgapTarget(
        "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=secret",
      ),
    ).toBe("novac2c.cdn.weixin.qq.com");
    expect(
      sanitizeAirgapTarget("https://evil.cdn.weixin.qq.com/c2c/download"),
    ).toBe("\u2026");
  });
});
