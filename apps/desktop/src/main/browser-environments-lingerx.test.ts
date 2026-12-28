// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createdPartitions = new Map<
  string,
  {
    readonly setPermissionRequestHandler: ReturnType<typeof vi.fn>;
    readonly setPermissionCheckHandler: ReturnType<typeof vi.fn>;
    readonly setDevicePermissionHandler: ReturnType<typeof vi.fn>;
    readonly setUSBProtectedClassesHandler: ReturnType<typeof vi.fn>;
    readonly setDisplayMediaRequestHandler: ReturnType<typeof vi.fn>;
    readonly clearStorageData: ReturnType<typeof vi.fn>;
    readonly clearCache: ReturnType<typeof vi.fn>;
    readonly webRequest: {
      readonly onBeforeRequest: ReturnType<typeof vi.fn>;
      handler?: (
        details: { readonly url: string },
        cb: (resp: { readonly cancel?: boolean }) => void,
      ) => void;
    };
    readonly cookies: {
      readonly set: ReturnType<typeof vi.fn>;
      readonly get: ReturnType<typeof vi.fn>;
      readonly remove: ReturnType<typeof vi.fn>;
    };
  }
>();

const mockAirgapEnabled = { current: false };

vi.mock("electron", () => {
  return {
    app: { once: vi.fn(), removeListener: vi.fn() },
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    nativeImage: { createFromBuffer: vi.fn(), createFromDataURL: vi.fn() },
    WebContentsView: vi.fn(),
    session: {
      fromPartition: vi.fn((partition: string) => {
        let existing = createdPartitions.get(partition);
        if (!existing) {
          const webRequest: {
            readonly onBeforeRequest: ReturnType<typeof vi.fn>;
            handler?: (
              details: { readonly url: string },
              cb: (resp: { readonly cancel?: boolean }) => void,
            ) => void;
          } = {
            onBeforeRequest: vi.fn((fn) => {
              webRequest.handler = fn;
            }),
          };
          existing = {
            setPermissionRequestHandler: vi.fn(),
            setPermissionCheckHandler: vi.fn(),
            setDevicePermissionHandler: vi.fn(),
            setUSBProtectedClassesHandler: vi.fn(),
            setDisplayMediaRequestHandler: vi.fn(),
            clearStorageData: vi.fn(async () => undefined),
            clearCache: vi.fn(async () => undefined),
            webRequest,
            cookies: {
              set: vi.fn(async () => undefined),
              get: vi.fn(async () => []),
              remove: vi.fn(async () => undefined),
            },
          };
          createdPartitions.set(partition, existing);
        }
        return existing;
      }),
    },
  };
});

vi.mock("./airgap-guard.js", () => ({
  isDesktopAirgapEnabled: () => mockAirgapEnabled.current,
  checkDesktopSessionUrl: (url: string) => {
    if (!mockAirgapEnabled.current) return true;
    return (
      url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")
    );
  },
}));

import {
  DEFAULT_BROWSER_ENV_ID,
  PREVIEW_PARTITION,
  clearSiteInPreviewSession,
  isValidBrowserEnvColor,
  normalizeBrowserEnvId,
  parseManualCookiesForDomain,
  previewPartitionForEnv,
} from "./browser-environments-lingerx.js";
import {
  clearPreviewPartitionForEnv,
  clearPreviewSiteInEnv,
  ensurePreviewSessionForEnv,
  importManualCookiesToPreviewPartition,
  resetPreviewSessionsForTests,
} from "./preview-views.js";
import { OpenKitchenBridge } from "./open-kitchen.js";
import { registerOpenKitchenIpcHandlers } from "./desktop-ipc-open-kitchen.js";
import { IPC } from "../shared/api.js";

describe("browser-environments-lingerx", () => {
  beforeEach(() => {
    createdPartitions.clear();
    resetPreviewSessionsForTests();
    mockAirgapEnabled.current = false;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("maps default to legacy partition and custom envs to isolated partitions while rejecting prototype keys", () => {
    expect(previewPartitionForEnv()).toBe(PREVIEW_PARTITION);
    expect(previewPartitionForEnv("default")).toBe(PREVIEW_PARTITION);
    expect(previewPartitionForEnv("work")).toBe(
      "persist:linger-preview-env-work",
    );
    expect(previewPartitionForEnv("personal-1")).toBe(
      "persist:linger-preview-env-personal-1",
    );

    for (const bad of ["__proto__", "constructor", "prototype", "../escape"]) {
      expect(normalizeBrowserEnvId(bad, true)).toBeUndefined();
      expect(() => previewPartitionForEnv(bad)).toThrow();
      expect(isValidBrowserEnvColor(bad)).toBe(false);
    }

    expect(isValidBrowserEnvColor("blue")).toBe(true);
    expect(isValidBrowserEnvColor("teal")).toBe(true);
    expect(isValidBrowserEnvColor("magenta")).toBe(false);
  });

  it("attaches Flight Mode webRequest guard and minimal permissions to every custom environment partition", () => {
    ensurePreviewSessionForEnv("work");
    const workSession = createdPartitions.get(
      "persist:linger-preview-env-work",
    );
    expect(workSession).toBeDefined();
    expect(workSession?.webRequest.handler).toBeTypeOf("function");

    mockAirgapEnabled.current = true;
    let externalRes: { readonly cancel?: boolean } = {};
    workSession?.webRequest.handler?.(
      { url: "https://example.com/app" },
      (r) => {
        externalRes = r;
      },
    );
    expect(externalRes.cancel).toBe(true);

    let localRes: { readonly cancel?: boolean } = {};
    workSession?.webRequest.handler?.(
      { url: "http://127.0.0.1:8080/health" },
      (r) => {
        localRes = r;
      },
    );
    expect(localRes.cancel).toBeUndefined();
  });

  it("strictly enforces single-domain manual cookie parsing and writes only to target env partition", async () => {
    const blocked = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([
        { name: "ok", value: "1", domain: ".github.com" },
        { name: "bad", value: "2", domain: ".google.com" },
      ]),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");

    const wildcard = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([{ name: "w", value: "1", domain: "*.github.com" }]),
    );
    expect(wildcard.ok).toBe(false);
    expect(wildcard.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");

    const count = await importManualCookiesToPreviewPartition(
      "work",
      "github.com",
      "Cookie: _gh_sess=abc123; logged_in=yes",
    );
    expect(count).toBe(2);

    const workSession = createdPartitions.get(
      "persist:linger-preview-env-work",
    );
    expect(workSession?.cookies.set).toHaveBeenCalledTimes(2);
    expect(createdPartitions.has(PREVIEW_PARTITION)).toBe(false);

    // Single-domain clear removes only matching domain cookies inside work.
    workSession?.cookies.get.mockResolvedValueOnce([
      { name: "_gh_sess", domain: ".github.com", path: "/", secure: true },
      { name: "other", domain: ".linear.app", path: "/", secure: true },
    ]);
    await clearPreviewSiteInEnv("work", "github.com");
    expect(workSession?.cookies.remove).toHaveBeenCalledTimes(1);
    expect(workSession?.cookies.remove).toHaveBeenCalledWith(
      "https://github.com/",
      "_gh_sess",
    );
  });

  it("protects default partition on delete while wiping custom partitions cleanly", async () => {
    await expect(
      clearPreviewPartitionForEnv(DEFAULT_BROWSER_ENV_ID, {
        allowDefault: false,
      }),
    ).rejects.toThrow();

    await clearPreviewPartitionForEnv("testing", { allowDefault: false });
    const testingSession = createdPartitions.get(
      "persist:linger-preview-env-testing",
    );
    expect(testingSession?.clearStorageData).toHaveBeenCalledTimes(1);
    expect(testingSession?.clearCache).toHaveBeenCalledTimes(1);
  });

  it("routes OpenKitchenBridge environment CRUD, cookie import, and IPC validation cleanly", async () => {
    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/open-kitchen/environments") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: [
                {
                  id: "default",
                  name: "Default",
                  color: "neutral",
                  is_default: true,
                },
                { id: "work", name: "Work", color: "blue", is_default: false },
              ],
            },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/environments/work/cookies/import"
      ) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              env_id: "work",
              domain: "github.com",
              format: "header",
              imported_count: 1,
              applied_live: false,
              profile_sites: {
                env_id: "work",
                profile_isolated: true,
                sites: [
                  {
                    domain: "github.com",
                    origin: "https://github.com",
                    cookie_count: 1,
                    active_session: false,
                  },
                ],
              },
            },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/environments/work/delete"
      ) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: [
                {
                  id: "default",
                  name: "Default",
                  color: "neutral",
                  is_default: true,
                },
              ],
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: { code: "not_found" } } };
    });

    const bridge = new OpenKitchenBridge({ requestDaemon });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const dispose = registerOpenKitchenIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      () => true,
      (v) => v,
      bridge,
    );

    const listed = await (handlers.get(
      IPC.openKitchenListEnvironments,
    )?.() as Promise<{
      readonly environments: readonly { readonly id: string }[];
    }>);
    expect(listed.environments.map((e) => e.id)).toEqual(["default", "work"]);

    // IPC rejects invalid color and default deletion before hitting daemon.
    expect(() =>
      handlers.get(IPC.openKitchenCreateEnvironment)?.({
        name: "Evil",
        color: "__proto__",
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenDeleteEnvironment)?.("default"),
    ).toThrow();

    // Importing cookies updates both daemon and Electron partition.
    const imported = await (handlers.get(IPC.openKitchenImportCookies)?.({
      envId: "work",
      domain: "github.com",
      rawText: "sid=xyz",
    }) as Promise<{ readonly ok: boolean; readonly importedCount?: number }>);
    expect(imported.ok).toBe(true);
    expect(imported.importedCount).toBe(1);
    const workSession = createdPartitions.get(
      "persist:linger-preview-env-work",
    );
    expect(workSession?.cookies.set).toHaveBeenCalledTimes(1);

    // Deleting env wipes its Electron partition.
    const deleted = await (handlers.get(IPC.openKitchenDeleteEnvironment)?.(
      "work",
    ) as Promise<{ readonly ok: boolean }>);
    expect(deleted.ok).toBe(true);
    expect(workSession?.clearStorageData).toHaveBeenCalledTimes(1);
    expect(workSession?.clearCache).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("propagates Electron partition clear and cookie write failures instead of swallowing them", async () => {
    let workDeleted = false;
    let deleteCallCount = 0;
    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/open-kitchen/environments") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: workDeleted
                ? [
                    {
                      id: "default",
                      name: "Default",
                      color: "neutral",
                      is_default: true,
                    },
                  ]
                : [
                    {
                      id: "default",
                      name: "Default",
                      color: "neutral",
                      is_default: true,
                    },
                    {
                      id: "work",
                      name: "Work",
                      color: "blue",
                      is_default: false,
                    },
                  ],
            },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/profiles/sites/clear"
      ) {
        return {
          status: 200,
          body: {
            ok: true,
            data: { env_id: "work", profile_isolated: true, sites: [] },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/environments/work/delete"
      ) {
        deleteCallCount += 1;
        workDeleted = true;
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: [
                {
                  id: "default",
                  name: "Default",
                  color: "neutral",
                  is_default: true,
                },
              ],
            },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/environments/work/cookies/import"
      ) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              env_id: "work",
              domain: "github.com",
              format: "header",
              imported_count: 1,
              applied_live: false,
              profile_sites: {
                env_id: "work",
                profile_isolated: true,
                sites: [],
              },
            },
          },
        };
      }
      return { status: 404, body: { ok: false } };
    });

    const bridge = new OpenKitchenBridge({ requestDaemon });
    ensurePreviewSessionForEnv("work");
    const workSession = createdPartitions.get(
      "persist:linger-preview-env-work",
    );
    expect(workSession).toBeDefined();

    workSession!.clearStorageData.mockRejectedValueOnce(
      new Error("storage locked"),
    );
    const clearSiteRes = await bridge.clearSiteSession("github.com", "work");
    expect(clearSiteRes.ok).toBe(false);
    expect(clearSiteRes.code).toBe("PREVIEW_PARTITION_CLEAR_FAILED");
    expect(clearSiteRes.error).toContain("storage locked");

    workSession!.clearStorageData.mockRejectedValueOnce(
      new Error("wipe failed"),
    );
    const clearAllRes = await bridge.clearAllSessions("work");
    expect(clearAllRes.ok).toBe(false);
    expect(clearAllRes.code).toBe("PREVIEW_PARTITION_CLEAR_FAILED");

    // Deleting an unknown env fails fast before touching Electron partitions.
    const missingRes = await bridge.deleteEnvironment("nonexistent");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.code).toBe("BROWSER_ENV_NOT_FOUND");
    expect(
      createdPartitions.has("persist:linger-preview-env-nonexistent"),
    ).toBe(false);

    // If Electron partition clear fails during deleteEnvironment, the daemon
    // delete route MUST NOT be called so the environment remains listed and
    // retryable by the user.
    workSession!.clearStorageData.mockRejectedValueOnce(
      new Error("delete wipe failed"),
    );
    const delRes = await bridge.deleteEnvironment("work");
    expect(delRes.ok).toBe(false);
    expect(delRes.code).toBe("PREVIEW_PARTITION_CLEAR_FAILED");
    expect(delRes.error).toContain("delete wipe failed");
    expect(delRes.snapshot).toBeUndefined();
    expect(deleteCallCount).toBe(0);
    expect(workDeleted).toBe(false);

    const stillListed = await bridge.listEnvironments();
    expect(stillListed.environments.map((e) => e.id)).toEqual([
      "default",
      "work",
    ]);

    workSession!.cookies.set.mockRejectedValueOnce(
      new Error("cookie db read-only"),
    );
    const importRes = await bridge.importCookies({
      envId: "work",
      domain: "github.com",
      rawText: "sid=xyz",
    });
    expect(importRes.ok).toBe(false);
    expect(importRes.code).toBe("PREVIEW_COOKIE_WRITE_FAILED");
    expect(importRes.error).toContain("cookie db read-only");

    // Retrying deleteEnvironment after the Electron partition error clears
    // wipes the partition and then deletes the environment from the daemon.
    const retryDelRes = await bridge.deleteEnvironment("work");
    expect(retryDelRes.ok).toBe(true);
    expect(deleteCallCount).toBe(1);
    expect(workDeleted).toBe(true);
    expect(retryDelRes.snapshot?.environments.map((e) => e.id)).toEqual([
      "default",
    ]);
  });

  it("keeps environment retryable when daemon delete fails after Electron partition clear", async () => {
    let failDeleteOnce = true;
    let deleted = false;
    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/open-kitchen/environments") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: deleted
                ? [
                    {
                      id: "default",
                      name: "Default",
                      color: "neutral",
                      is_default: true,
                    },
                  ]
                : [
                    {
                      id: "default",
                      name: "Default",
                      color: "neutral",
                      is_default: true,
                    },
                    {
                      id: "staging",
                      name: "Staging",
                      color: "orange",
                      is_default: false,
                    },
                  ],
            },
          },
        };
      }
      if (
        method === "POST" &&
        reqPath === "/open-kitchen/environments/staging/delete"
      ) {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          return {
            status: 409,
            body: {
              ok: false,
              error: {
                code: "ENV_STOP_FAILED",
                message: "active browser process did not exit",
              },
            },
          };
        }
        deleted = true;
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              default_env_id: "default",
              environments: [
                {
                  id: "default",
                  name: "Default",
                  color: "neutral",
                  is_default: true,
                },
              ],
            },
          },
        };
      }
      return { status: 404, body: { ok: false } };
    });

    const bridge = new OpenKitchenBridge({ requestDaemon });
    const first = await bridge.deleteEnvironment("staging");
    expect(first.ok).toBe(false);
    expect(first.code).toBe("ENV_STOP_FAILED");
    expect(deleted).toBe(false);

    const listed = await bridge.listEnvironments();
    expect(listed.environments.map((e) => e.id)).toEqual([
      "default",
      "staging",
    ]);

    const second = await bridge.deleteEnvironment("staging");
    expect(second.ok).toBe(true);
    expect(deleted).toBe(true);
    expect(second.snapshot?.environments.map((e) => e.id)).toEqual(["default"]);
  });

  it("enforces Go/TS parity for IPC Zod schemas, rejectedDomains bounds, cookie edge cases, and subdomain clearing", async () => {
    const requestDaemon = vi.fn(async () => ({
      status: 200,
      body: { ok: true, data: {} },
    }));
    const bridge = new OpenKitchenBridge({ requestDaemon });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const dispose = registerOpenKitchenIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      () => true,
      (v) => v,
      bridge,
    );

    // Reject hasownproperty and reserved default names (English & Chinese) at IPC layer.
    for (const badName of [
      "default",
      "Default Environment",
      "\u9ed8\u8ba4",
      "\u9ed8\u8ba4\u73af\u5883",
      "hasOwnProperty",
      "__proto__",
    ]) {
      expect(() =>
        handlers.get(IPC.openKitchenCreateEnvironment)?.({
          name: badName,
          color: "blue",
        }),
      ).toThrow();
    }
    expect(() =>
      handlers.get(IPC.openKitchenDeleteEnvironment)?.("hasownproperty"),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenClearSiteSession)?.("..github.com"),
    ).toThrow();

    // Unicode code point counting: 40 astral emojis pass; 41 fail.
    const fortyEmojis = "\u{1F680}".repeat(40);
    const fortyOneEmojis = "\u{1F680}".repeat(41);
    expect(() =>
      handlers.get(IPC.openKitchenCreateEnvironment)?.({
        name: fortyEmojis,
        color: "blue",
      }),
    ).not.toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenCreateEnvironment)?.({
        name: fortyOneEmojis,
        color: "blue",
      }),
    ).toThrow();
    dispose();

    // Multi-leading dots, non-string values, and expiration edge cases.
    expect(parseManualCookiesForDomain("..github.com", "sid=1").errorCode).toBe(
      "INVALID_DOMAIN",
    );
    expect(
      parseManualCookiesForDomain(
        "github.com",
        JSON.stringify([{ name: "a", value: "1", domain: "..github.com" }]),
      ).rejectedDomains,
    ).toEqual(["(invalid)"]);
    expect(
      parseManualCookiesForDomain(
        "github.com",
        JSON.stringify([{ name: "a", value: 123, domain: ".github.com" }]),
      ).errorCode,
    ).toBe("INVALID_COOKIE_FORMAT");

    const expFallback = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([
        {
          name: "a",
          value: "1",
          domain: ".github.com",
          expirationDate: 0,
          expires: 1893456000,
        },
        {
          name: "b",
          value: "2",
          domain: ".github.com",
          expirationDate: -50,
        },
      ]),
    );
    expect(expFallback.ok).toBe(true);
    expect(expFallback.cookies[0]?.expirationDate).toBe(1893456000);
    expect(expFallback.cookies[1]?.expirationDate).toBeUndefined();

    // Sanitized & bounded rejectedDomains: never echoes huge bogus payloads.
    const huge = "bad-".repeat(12000);
    const hugeRes = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([{ name: "a", value: "1", domain: huge }]),
    );
    expect(hugeRes.rejectedDomains).toEqual(["(invalid)"]);
    expect((hugeRes.errorMessage ?? "").length).toBeLessThan(512);

    const manyForeign = Array.from({ length: 25 }, (_, i) => ({
      name: `c${i}`,
      value: "1",
      domain: `.foreign-${String(i).padStart(2, "0")}.example.org`,
    }));
    const manyRes = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify(manyForeign),
    );
    expect(manyRes.rejectedDomains.length).toBeLessThanOrEqual(10);
    expect(manyRes.rejectedDomains.join(", ").length).toBeLessThanOrEqual(256);

    // clearSiteInPreviewSession clears cookie subdomains and matching extraOrigins
    // while ignoring foreign origins.
    const ses = ensurePreviewSessionForEnv("work");
    const mockSes = createdPartitions.get("persist:linger-preview-env-work")!;
    mockSes.cookies.get.mockResolvedValueOnce([
      { name: "s", domain: ".auth.github.com", path: "/", secure: true },
    ]);
    await clearSiteInPreviewSession(ses, "github.com", [
      "https://app.github.com:8443",
      "https://unrelated.example.com",
    ]);
    const clearedOrigins = mockSes.clearStorageData.mock.calls.map(
      (call) => (call[0] as { readonly origin?: string })?.origin,
    );
    expect(clearedOrigins).toContain("https://auth.github.com");
    expect(clearedOrigins).toContain("https://app.github.com:8443");
    expect(clearedOrigins).not.toContain("https://unrelated.example.com");
  });

  it("never touches safeStorage, /usr/bin/security, global --use-mock-keychain, or external browser paths", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const file of [
      "browser-environments-lingerx.ts",
      "browser-environments-cookies-lingerx.ts",
      "preview-views.ts",
    ]) {
      const source = fs.readFileSync(path.join(dir, file), "utf8");
      // Strip comments so policy comments explaining prohibitions do not trigger false positives.
      const codeOnly = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const forbidden of [
        "safeStorage",
        "/usr/bin/security",
        "commandLine.appendSwitch",
        "--use-mock-keychain",
        "Google/Chrome",
        "Cookies.binarycookies",
        "Login Data",
        "Library/Safari",
      ]) {
        expect(codeOnly).not.toContain(forbidden);
      }
    }
  });
});
