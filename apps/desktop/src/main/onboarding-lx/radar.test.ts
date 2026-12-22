import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ONBOARDING_LX_HARNESS_IDS } from "../../shared/onboarding-lx.js";
import {
  defaultInstallAuditPath,
  WEB_INSTALLER_AUDIT_SCHEMA,
} from "./install-audit.js";
import {
  assertLoopbackHttpUrl,
  scanLocalEnvironment,
  type LoopbackFetch,
} from "./radar.js";

const GIB = 1024 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lingerx-radar-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("onboarding-lx local environment radar", () => {
  it("enforces loopback-only HTTP URLs and blocks outbound internet hosts", () => {
    expect(
      assertLoopbackHttpUrl("http://127.0.0.1:11434/api/tags").hostname,
    ).toBe("127.0.0.1");
    expect(
      assertLoopbackHttpUrl("http://localhost:3425/api/hello").hostname,
    ).toBe("localhost");
    expect(() =>
      assertLoopbackHttpUrl("https://api.openai.com/v1/models"),
    ).toThrow(/non-HTTP/i);
    expect(() =>
      assertLoopbackHttpUrl("http://192.168.1.25:11434/api/tags"),
    ).toThrow(/non-loopback/i);
    expect(() => assertLoopbackHttpUrl("http://example.com/v1/models")).toThrow(
      /non-loopback/i,
    );
  });

  it("scans a clean machine with zero engines, zero outbound bytes, and honest hardware recommendation", async () => {
    const home = makeTempDir();
    const fetchLoopback: LoopbackFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    const snapshot = await scanLocalEnvironment({
      platform: "darwin",
      arch: "arm64",
      totalMemoryBytes: 16 * GIB,
      homeDir: home,
      lingerHomeDir: path.join(home, ".lingerx"),
      env: { PATH: "" },
      fetchLoopback,
      fileExists: async () => false,
      readTextFile: async () => null,
      freeDiskBytes: async () => 120 * GIB,
    });

    expect(snapshot.outboundBytes).toBe(0);
    expect(snapshot.scanning).toBe(false);
    expect(snapshot.installAudit).toBeNull();
    expect(snapshot.hardware.unifiedMemory).toBe(true);
    expect(snapshot.hardware.tier).toBe("medium");
    expect(snapshot.hardware.recommendedModelId).toBe("qwen3-8b:Q4_K_M");
    expect(snapshot.hardware.recommendedModelBytes).toBeGreaterThan(4 * GIB);
    expect(snapshot.hardware.diskSufficient).toBe(true);
    expect(snapshot.harnesses).toHaveLength(ONBOARDING_LX_HARNESS_IDS.length);
    expect(
      snapshot.harnesses.every((h) => !h.installed && !h.authenticated),
    ).toBe(true);
    expect(snapshot.engines.every((e) => e.status === "unavailable")).toBe(
      true,
    );
    expect(snapshot.summary.readyCount).toBe(0);
    expect(snapshot.summary.defaultRoute).toBe("local");
  });

  it("discovers all 9 harnesses, 5 local engines/Magpie, and verified install-audit concurrently", async () => {
    const home = makeTempDir();
    const lingerHome = path.join(home, ".lingerx");
    const auditFile = defaultInstallAuditPath(lingerHome);
    mkdirSync(path.dirname(auditFile), { recursive: true });
    writeFileSync(
      auditFile,
      JSON.stringify({
        schema: WEB_INSTALLER_AUDIT_SCHEMA,
        installerVersion: "0.5.0",
        manifest: { domain: "github.com", ed25519Verified: true },
        components: [
          { id: "core", sizeBytes: 50_000_000, sha256Verified: true },
        ],
        networkEvents: [{ target: "github.com", received: 50_000_000 }],
      }),
    );

    const fetchLoopback: LoopbackFetch = vi.fn(async (url) => {
      if (url === "http://127.0.0.1:8123/v1/models") {
        return jsonResponse({ data: [{ id: "mlx-community/Qwen3-14B-4bit" }] });
      }
      if (url === "http://127.0.0.1:11434/api/tags") {
        return jsonResponse({
          models: [{ name: "qwen3:8b" }, { name: "llama3.2:latest" }],
        });
      }
      if (url === "http://127.0.0.1:1234/v1/models") {
        return jsonResponse({ data: [{ id: "deepseek-r1-distill" }] });
      }
      if (url === "http://127.0.0.1:8080/health") {
        return jsonResponse({ status: "ok" });
      }
      if (url === "http://127.0.0.1:8080/v1/models") {
        return jsonResponse({ data: [{ id: "local-gguf" }] });
      }
      if (url === "http://127.0.0.1:3425/api/hello") {
        return jsonResponse({ version: "1.4.0" });
      }
      if (url === "http://127.0.0.1:3425/v1/models") {
        return jsonResponse({
          data: [{ id: "claude-sonnet-4" }, { id: "gpt-5" }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const runDaemonProbe = vi.fn(async () =>
      JSON.stringify({
        schema: "linger.daemon.runtime-probe/v1",
        runtimes: ONBOARDING_LX_HARNESS_IDS.map((id) => ({
          type: id,
          status: id === "hermes" ? "not_installed" : "ready",
          installed: id !== "hermes",
          authenticated: id !== "hermes" && id !== "pi",
          version: "2.1.0",
        })),
      }),
    );

    const snapshot = await scanLocalEnvironment({
      platform: "darwin",
      arch: "arm64",
      totalMemoryBytes: 36 * GIB,
      homeDir: home,
      lingerHomeDir: lingerHome,
      daemonExecutable: async () => "/usr/local/bin/linger-computer-daemon",
      runDaemonProbe,
      fetchLoopback,
      fileExists: async (p) => p === "/Applications/oMLX.app",
      readTextFile: async (p) =>
        p.endsWith("settings.json")
          ? JSON.stringify({ server: { host: "127.0.0.1", port: 8123 } })
          : null,
      freeDiskBytes: async () => 250 * GIB,
    });

    expect(snapshot.outboundBytes).toBe(0);
    expect(snapshot.installAudit?.verified).toBe(true);
    expect(snapshot.hardware.tier).toBe("high");
    expect(snapshot.harnesses.map((h) => h.id)).toEqual([
      ...ONBOARDING_LX_HARNESS_IDS,
    ]);
    expect(snapshot.harnesses.filter((h) => h.authenticated)).toHaveLength(7);
    expect(
      snapshot.harnesses.find((h) => h.id === "gemini")?.authenticated,
    ).toBe(true);
    expect(
      snapshot.harnesses.find((h) => h.id === "cursor")?.authenticated,
    ).toBe(true);
    expect(
      snapshot.harnesses.find((h) => h.id === "opencode")?.authenticated,
    ).toBe(true);
    expect(snapshot.engines.map((e) => [e.id, e.status, e.modelCount])).toEqual(
      [
        ["omlx", "ready", 1],
        ["ollama", "ready", 2],
        ["lmstudio", "ready", 1],
        ["llamacpp", "ready", 1],
        ["magpie", "ready", 2],
      ],
    );
    expect(snapshot.summary.hasReadyLocalEngine).toBe(true);
    expect(snapshot.summary.hasReadyHarness).toBe(true);
    expect(snapshot.summary.hasMagpie).toBe(true);
  });

  it("degrades individual timed-out probes without blocking sibling probes", async () => {
    const home = makeTempDir();
    const fetchLoopback: LoopbackFetch = vi.fn<LoopbackFetch>(
      async (url, init) => {
        if (url.includes("11434")) {
          return jsonResponse({ models: [{ name: "qwen3:4b" }] });
        }
        // Simulate hanging server that aborts when per-probe timeout fires.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    );

    const started = Date.now();
    const snapshot = await scanLocalEnvironment({
      platform: "linux",
      arch: "x64",
      totalMemoryBytes: 16 * GIB,
      homeDir: home,
      lingerHomeDir: path.join(home, ".lingerx"),
      env: { PATH: "/mock/bin" },
      fetchLoopback,
      fileExists: async (p) =>
        p === "/mock/bin/claude" ||
        p === path.join(home, ".claude", ".credentials.json"),
      readTextFile: async () => null,
      freeDiskBytes: async () => 40 * GIB,
      httpTimeoutMs: 60,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(snapshot.engines.find((e) => e.id === "ollama")?.status).toBe(
      "ready",
    );
    expect(snapshot.engines.find((e) => e.id === "lmstudio")?.status).toBe(
      "timeout",
    );
    expect(snapshot.harnesses.find((h) => h.id === "claude")).toMatchObject({
      installed: true,
      authenticated: true,
      source: "fallback",
    });
  });

  it("detects DeepSeek Harness bundled CLI on macOS and Windows with credentials", async () => {
    const home = makeTempDir();
    const emptyFetch: LoopbackFetch = vi.fn<LoopbackFetch>(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
      text: async () => "",
    }));

    const macAppBinary =
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
    const macCreds = path.join(home, ".dsh", ".credentials.yaml");
    const macSnapshot = await scanLocalEnvironment({
      platform: "darwin",
      arch: "arm64",
      totalMemoryBytes: 24 * GIB,
      homeDir: home,
      lingerHomeDir: path.join(home, ".lingerx"),
      env: { PATH: "/empty/bin" },
      fetchLoopback: emptyFetch,
      fileExists: async (p) => p === macAppBinary || p === macCreds,
      readTextFile: async () => null,
      freeDiskBytes: async () => 80 * GIB,
      httpTimeoutMs: 40,
    });
    expect(macSnapshot.harnesses.find((h) => h.id === "dsh")).toMatchObject({
      id: "dsh",
      label: "DeepSeek Harness",
      installed: true,
      authenticated: true,
      executable: macAppBinary,
      source: "fallback",
    });

    const winBinary =
      "C:\\Users\\demo\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.exe";
    const winSnapshot = await scanLocalEnvironment({
      platform: "win32",
      arch: "x64",
      totalMemoryBytes: 24 * GIB,
      homeDir: "C:\\Users\\demo",
      lingerHomeDir: "C:\\Users\\demo\\.lingerx",
      env: {
        LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
        PATH: "",
      },
      fetchLoopback: emptyFetch,
      fileExists: async (p) => p === winBinary,
      readTextFile: async () => null,
      freeDiskBytes: async () => 80 * GIB,
      httpTimeoutMs: 40,
    });
    expect(winSnapshot.harnesses.find((h) => h.id === "dsh")).toMatchObject({
      id: "dsh",
      label: "DeepSeek Harness",
      installed: true,
      authenticated: false,
      executable: winBinary,
      source: "fallback",
    });
  });
});
