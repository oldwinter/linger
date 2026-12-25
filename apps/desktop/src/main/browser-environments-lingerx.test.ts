// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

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
});
