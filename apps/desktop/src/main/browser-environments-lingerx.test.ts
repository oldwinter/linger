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
  importManualCookiesToSession,
  isValidBrowserEnvColor,
  normalizeBrowserEnvId,
  normalizeManageableDomain,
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

  it("rejects ICANN and private public suffixes in TS with exact Go daemon parity", () => {
    // Exact PoC: co.uk supercookie paste must be rejected fail-closed.
    const coUkPaste = parseManualCookiesForDomain(
      "co.uk",
      JSON.stringify([
        { name: "sid", value: "1", domain: ".co.uk", path: "/", secure: true },
        {
          name: "bank",
          value: "2",
          domain: "bank.co.uk",
          path: "/",
          secure: true,
        },
      ]),
    );
    expect(coUkPaste.ok).toBe(false);
    expect(coUkPaste.errorCode).toBe("INVALID_DOMAIN");
    expect(coUkPaste.cookies).toEqual([]);

    for (const suffix of [
      "co.uk",
      ".co.uk",
      "CO.UK",
      "com.cn",
      "org.uk",
      "edu.cn",
      "foo.sch.uk",
      "foo.ck",
      "xn--55qx5d.cn",
      "xn--fiqs8s",
      "github.io",
      "s3.amazonaws.com",
      "appspot.com",
      "vercel.app",
      "pages.dev",
      "github.com.",
      "..github.com",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "github.com\r\n",
    ]) {
      expect(normalizeManageableDomain(suffix)).toBeUndefined();
      const res = parseManualCookiesForDomain(suffix, "sid=1");
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("INVALID_DOMAIN");
    }

    for (const validDomain of [
      "example.co.uk",
      "foo.github.io",
      "mybucket.s3.amazonaws.com",
      "www.ck",
      "foo.xn--55qx5d.cn",
    ]) {
      expect(normalizeManageableDomain(validDomain)).toBe(validDomain);
      const res = parseManualCookiesForDomain(validDomain, "sid=1");
      expect(res.ok).toBe(true);
      expect(res.domain).toBe(validDomain);
    }

    // Subdomain cookie targeting a private public suffix under a valid parent domain is blocked.
    const s3Super = parseManualCookiesForDomain(
      "amazonaws.com",
      JSON.stringify([
        {
          name: "super",
          value: "1",
          domain: ".s3.amazonaws.com",
          path: "/",
          secure: true,
        },
      ]),
    );
    expect(s3Super.ok).toBe(false);
    expect(s3Super.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
  });

  it("enforces RFC 6265bis __Host- and __Secure- prefix rules and omits domain for host-only Electron cookies", async () => {
    // Exact PoC: prefix-violating __Host- and __Secure- cookies must be rejected.
    const poc = parseManualCookiesForDomain(
      "app.example.com",
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "x",
          domain: ".app.example.com",
          path: "/admin",
          secure: false,
        },
        {
          name: "__Secure-tok",
          value: "y",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
    );
    expect(poc.ok).toBe(false);
    expect(poc.errorCode).toBe("INVALID_COOKIE_PREFIX");
    expect(poc.cookies).toEqual([]);

    const invalidPayloads = [
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
      JSON.stringify([
        {
          name: "__host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/admin",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__HOST-sid",
          value: "1",
          domain: "app.example.com",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "admin",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: ".app.example.com",
          path: "/",
          secure: true,
          hostOnly: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: true,
          hostOnly: false,
        },
      ]),
      JSON.stringify([
        {
          name: "__SECURE-tok",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
      JSON.stringify([
        {
          name: "ok",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: true,
        },
        {
          name: "__Host-bad",
          value: "2",
          domain: ".app.example.com",
          path: "/",
          secure: true,
        },
      ]),
      "Set-Cookie: __Host-sid=abc; Domain=app.example.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: __Host-sid=abc; Secure; HttpOnly",
      "Set-Cookie: __Host-sid=abc; Path=/; HttpOnly",
      "Set-Cookie: __Secure-tok=abc; Path=/; HttpOnly",
      "# Netscape HTTP Cookie File\napp.example.com\tTRUE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n",
    ];
    for (const payload of invalidPayloads) {
      const res = parseManualCookiesForDomain("app.example.com", payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("INVALID_COOKIE_PREFIX");
      expect(res.cookies).toEqual([]);
    }

    // Valid __Host- and __Secure- cookies write https:// URLs and omit domain on host-only cookies.
    const validJson = JSON.stringify([
      {
        name: "__Host-sid",
        value: "v1",
        domain: "app.example.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
      },
      {
        name: "__Secure-tok",
        value: "v2",
        domain: ".app.example.com",
        path: "/admin",
        secure: true,
        httpOnly: true,
      },
    ]);
    const ses = ensurePreviewSessionForEnv("prefix-test");
    const mockSes = createdPartitions.get(
      "persist:linger-preview-env-prefix-test",
    )!;
    const written = await importManualCookiesToSession(
      ses,
      "app.example.com",
      validJson,
    );
    expect(written).toBe(2);
    expect(mockSes.cookies.set).toHaveBeenCalledTimes(2);
    const firstDetails = mockSes.cookies.set.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    const secondDetails = mockSes.cookies.set.mock.calls[1]?.[0] as Record<
      string,
      unknown
    >;
    expect(firstDetails.url).toBe("https://app.example.com/");
    expect(firstDetails.domain).toBeUndefined();
    expect(firstDetails.secure).toBe(true);
    expect(firstDetails.httpOnly).toBe(true);
    expect(secondDetails.url).toBe("https://app.example.com/admin");
    expect(secondDetails.domain).toBe(".app.example.com");
    expect(secondDetails.secure).toBe(true);

    // Valid Netscape host-only (FALSE) __Host- cookie succeeds.
    const nsValid = parseManualCookiesForDomain(
      "app.example.com",
      "# Netscape HTTP Cookie File\napp.example.com\tFALSE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n",
    );
    expect(nsValid.ok).toBe(true);
    expect(nsValid.cookies[0]?.hostOnly).toBe(true);
  });

  it("parses Set-Cookie attributes faithfully, blocks cross-domain Domain=evil.com, and preserves HttpOnly", () => {
    // Exact PoC and smuggling variants must fail-closed with COOKIE_DOMAIN_MISMATCH.
    for (const payload of [
      "session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "session=secret123; Domain=evil.com; Domain=github.com; Path=/; Secure; HttpOnly",
      "session=secret123; Domain=github.com; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: ok=1; Path=/; Secure; HttpOnly\nSet-Cookie: bad=2; Domain=evil.com; Path=/; Secure",
    ]) {
      const res = parseManualCookiesForDomain("github.com", payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
      expect(res.rejectedDomains).toContain("evil.com");
      expect(res.cookies).toEqual([]);
    }

    const emptyDomain = parseManualCookiesForDomain(
      "github.com",
      "session=secret123; Domain=; Path=/; Secure; HttpOnly",
    );
    expect(emptyDomain.ok).toBe(false);
    expect(emptyDomain.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
    expect(emptyDomain.rejectedDomains).toEqual(["(invalid)"]);

    // Preserves HttpOnly=true, Secure=false when omitted, Path, SameSite, and Expires.
    const preserved = parseManualCookiesForDomain(
      "github.com",
      "session=secret123; Path=/app; HttpOnly; SameSite=Strict; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
    );
    expect(preserved.ok).toBe(true);
    expect(preserved.cookies).toEqual([
      {
        name: "session",
        value: "secret123",
        domain: "github.com",
        hostOnly: true,
        path: "/app",
        secure: false,
        httpOnly: true,
        sameSite: "strict",
        expirationDate: 2139722880,
      },
    ]);

    // Matching Domain, value containing '=', Secure, HttpOnly, and Max-Age precedence over Expires.
    const withDomain = parseManualCookiesForDomain(
      "github.com",
      "Set-Cookie: tok=abc==; Domain=.github.com; Path=/v2; Secure; HttpOnly; SameSite=Lax; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    expect(withDomain.ok).toBe(true);
    expect(withDomain.cookies[0]?.value).toBe("abc==");
    expect(withDomain.cookies[0]?.domain).toBe(".github.com");
    expect(withDomain.cookies[0]?.hostOnly).toBe(false);
    expect(withDomain.cookies[0]?.secure).toBe(true);
    expect(withDomain.cookies[0]?.httpOnly).toBe(true);
    expect(withDomain.cookies[0]?.sameSite).toBe("lax");
    expect(withDomain.cookies[0]?.expirationDate).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
  });

  it("checks domain consistency before dropping malformed or control-character cookies", () => {
    // Exact PoC: malformed CRLF cookie carrying evil.com must reject the batch.
    const cases: ReadonlyArray<{
      readonly payload: string;
      readonly expectedRejected: string;
    }> = [
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "bad\r\ninject", value: "2", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "", value: "2", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "x", value: "a\u0000b", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "x", value: "1", domain: "evil.com", path: "/a\r\nb" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload:
          "# Netscape HTTP Cookie File\n.github.com\tTRUE\t/\tTRUE\t1893456000\tok\t1\n.evil.com\tTRUE\t/\tTRUE\t1893456000\tbad;name\t2\n",
        expectedRejected: "evil.com",
      },
      {
        payload: "Set-Cookie: ; Domain=evil.com; Path=/; Secure",
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com\r\n" },
        ]),
        expectedRejected: "(invalid)",
      },
    ];
    for (const tc of cases) {
      const res = parseManualCookiesForDomain("github.com", tc.payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
      expect(res.rejectedDomains).toContain(tc.expectedRejected);
      expect(res.cookies).toEqual([]);
    }

    // Trailing CRLF on a cookie name must not be silently stripped by trim().
    const crlfName = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([{ name: "ok\r\n", value: "1", domain: "github.com" }]),
    );
    expect(crlfName.ok).toBe(false);
    expect(crlfName.cookies).toEqual([]);
  });

  it("rolls back already-written cookies when a mid-batch Electron session write fails", async () => {
    const ses = ensurePreviewSessionForEnv("rollback-test");
    const mockSes = createdPartitions.get(
      "persist:linger-preview-env-rollback-test",
    )!;
    // Seed one pre-existing cookie ("first") so rollback must restore it,
    // while removing a newly inserted cookie ("second") when "third" fails.
    mockSes.cookies.get.mockResolvedValueOnce([
      {
        name: "first",
        value: "old-value",
        domain: "github.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
      },
    ]);
    mockSes.cookies.set
      .mockResolvedValueOnce(undefined) // first overwrite succeeds
      .mockResolvedValueOnce(undefined) // second insert succeeds
      .mockRejectedValueOnce(new Error("cookie db busy")) // third fails
      .mockResolvedValueOnce(undefined); // rollback restores first

    await expect(
      importManualCookiesToSession(
        ses,
        "github.com",
        "first=new-value; second=ghost; third=boom",
      ),
    ).rejects.toThrow("cookie db busy");

    expect(mockSes.cookies.remove).toHaveBeenCalledTimes(1);
    expect(mockSes.cookies.remove).toHaveBeenCalledWith(
      "https://github.com/",
      "second",
    );
    // Fourth cookies.set call restores prior "first" cookie verbatim.
    expect(mockSes.cookies.set).toHaveBeenCalledTimes(4);
    expect(mockSes.cookies.set.mock.calls[3]?.[0]).toMatchObject({
      url: "https://github.com/",
      name: "first",
      value: "old-value",
      secure: true,
      httpOnly: true,
    });
  });

  it("never touches safeStorage, /usr/bin/security, global --use-mock-keychain, or external browser paths", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const file of [
      "browser-environments-lingerx.ts",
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
