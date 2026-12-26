// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  act,
  cleanup,
  within,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OpenKitchenSessionsSection } from "../open-kitchen-sessions-section";
import { resetOpenKitchenStoreForTests } from "../open-kitchen-store";
import type {
  BrowserEnvironment,
  OpenKitchenBridgeApi,
  OpenKitchenProfileSite,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
} from "../open-kitchen-types";
import { OpenKitchenViewportCard } from "../open-kitchen-viewport";
import { UrlPreviewPanel } from "@/features/rooms/task-sidebar/url-preview-panel";
import { getBrowserEnvColorStyle } from "./browser-env-colors";

function createSnapshot(): OpenKitchenSnapshot {
  return {
    daemonInstanceId: "ok-test-env",
    stateSeq: 1,
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    sessions: [],
    updatedAt: "2026-12-25T18:00:00Z",
  };
}

function createEnvBridge() {
  let envs: BrowserEnvironment[] = [
    { id: "default", name: "Default", color: "neutral", isDefault: true },
    { id: "work", name: "Work", color: "blue", isDefault: false },
  ];
  const sitesByEnv: Record<string, OpenKitchenProfileSite[]> = {
    default: [
      {
        domain: "legacy.org",
        origin: "https://legacy.org",
        cookieCount: 3,
        activeSession: false,
      },
    ],
    work: [
      {
        domain: "github.com",
        origin: "https://github.com",
        cookieCount: 9,
        activeSession: true,
      },
    ],
  };

  const snap = createSnapshot();
  const bridge: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => snap),
    subscribe: vi.fn((cb) => {
      queueMicrotask(() => cb(snap));
      return () => {};
    }),
    setWatching: vi.fn(async () => ({ ok: true, snapshot: snap })),
    startTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
    resumeTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
    sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: snap })),
    stopSession: vi.fn(async () => ({ ok: true, snapshot: snap })),
    listProfileSites: vi.fn(async (envId = "default") => ({
      envId,
      profileIsolated: true,
      sites: sitesByEnv[envId] ?? [],
    })),
    clearSiteSession: vi.fn(async (domain, envId = "default") => {
      sitesByEnv[envId] = (sitesByEnv[envId] ?? []).filter(
        (s) => s.domain !== domain,
      );
      return {
        ok: true,
        profileSites: {
          envId,
          profileIsolated: true,
          sites: sitesByEnv[envId] ?? [],
        },
      };
    }),
    clearAllSessions: vi.fn(async (envId = "default") => {
      sitesByEnv[envId] = [];
      return {
        ok: true,
        profileSites: { envId, profileIsolated: true, sites: [] },
      };
    }),
    listEnvironments: vi.fn(async () => ({
      defaultEnvId: "default",
      environments: [...envs],
    })),
    createEnvironment: vi.fn(async ({ name, color }) => {
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const created: BrowserEnvironment = {
        id,
        name,
        color,
        isDefault: false,
      };
      envs = [...envs, created];
      sitesByEnv[id] = [];
      return {
        ok: true,
        environment: created,
        snapshot: { defaultEnvId: "default", environments: [...envs] },
      };
    }),
    updateEnvironment: vi.fn(async ({ id, name, color }) => {
      envs = envs.map((e) => (e.id === id ? { ...e, name, color } : e));
      const updated = envs.find((e) => e.id === id);
      return {
        ok: true,
        ...(updated ? { environment: updated } : {}),
        snapshot: { defaultEnvId: "default", environments: [...envs] },
      };
    }),
    deleteEnvironment: vi.fn(async (id) => {
      envs = envs.filter((e) => e.id !== id);
      delete sitesByEnv[id];
      return {
        ok: true,
        snapshot: { defaultEnvId: "default", environments: [...envs] },
      };
    }),
    previewCookieImport: vi.fn(async ({ envId, domain, rawText }) => {
      if (rawText.includes("evil.com")) {
        return {
          envId,
          domain,
          format: "json",
          validCount: 0,
          rejectedCount: 1,
          rejectedDomains: ["evil.com"],
          canImport: false,
          errorCode: "COOKIE_DOMAIN_MISMATCH",
          errorMessage:
            "Blocked: pasted cookies contain domains outside target.",
        };
      }
      return {
        envId,
        domain,
        format: "header",
        validCount: 2,
        rejectedCount: 0,
        cookieNames: ["_gh_sess", "logged_in"],
        canImport: true,
      };
    }),
    importCookies: vi.fn(async ({ envId, domain }) => {
      const nextSite: OpenKitchenProfileSite = {
        domain,
        origin: `https://${domain}`,
        cookieCount: 2,
        activeSession: false,
      };
      sitesByEnv[envId] = [
        ...(sitesByEnv[envId] ?? []).filter((s) => s.domain !== domain),
        nextSite,
      ];
      return {
        ok: true,
        envId,
        domain,
        format: "header",
        importedCount: 2,
        appliedLive: false,
        profileSites: {
          envId,
          profileIsolated: true,
          sites: sitesByEnv[envId] ?? [],
        },
      };
    }),
  };

  return bridge;
}

describe("browser-env-lingerx", () => {
  beforeEach(() => {
    resetOpenKitchenStoreForTests();
    delete (window as OpenKitchenWindow).lingerDesktop;
  });

  afterEach(() => {
    cleanup();
    resetOpenKitchenStoreForTests();
    delete (window as OpenKitchenWindow).lingerDesktop;
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("guards color lookup against prototype keys", () => {
    const neutral = getBrowserEnvColorStyle("neutral");
    expect(getBrowserEnvColorStyle("__proto__")).toEqual(neutral);
    expect(getBrowserEnvColorStyle("constructor")).toEqual(neutral);
    expect(getBrowserEnvColorStyle("blue").hex).toBe("#3b82f6");
  });

  it("keeps the current environment visible after a delayed sign-out in a previous tab", async () => {
    const bridge = createEnvBridge();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(bridge.clearSiteSession).mockImplementationOnce(async () => {
      await pending;
      return {
        ok: true,
        profileSites: { envId: "default", profileIsolated: true, sites: [] },
      };
    });
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };
    render(<OpenKitchenSessionsSection compact />);
    const site = await screen.findByText("legacy.org");
    fireEvent.click(within(site.closest("li")!).getByRole("button"));
    expect(bridge.clearSiteSession).toHaveBeenCalledWith(
      "legacy.org",
      "default",
    );
    fireEvent.click(screen.getByTestId("browser-env-tab-work"));
    await screen.findByText("github.com");
    await act(async () => {
      finish();
      await pending;
    });
    expect(screen.queryByText("github.com")).not.toBeNull();
    expect(screen.queryByText("legacy.org")).toBeNull();
  });

  it("switches environments, creates and deletes custom envs with confirmation, and isolates sites", async () => {
    const bridge = createEnvBridge();
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    render(<OpenKitchenSessionsSection />);

    // Default environment shows legacy.org and has no edit/delete controls.
    await screen.findByText("legacy.org");
    expect(screen.queryByTestId("browser-env-delete-button")).toBeNull();

    // Switch to Work environment -> shows github.com instead of legacy.org.
    fireEvent.click(screen.getByTestId("browser-env-tab-work"));
    await screen.findByText("github.com");
    expect(screen.queryByText("legacy.org")).toBeNull();

    // Create a new Personal environment with green color.
    fireEvent.click(screen.getByTestId("browser-env-add-button"));
    fireEvent.change(screen.getByTestId("browser-env-name-input"), {
      target: { value: "Personal" },
    });
    fireEvent.click(screen.getByTestId("browser-env-color-green"));
    fireEvent.click(screen.getByTestId("browser-env-save-button"));

    await screen.findByTestId("browser-env-tab-personal");
    expect(bridge.createEnvironment).toHaveBeenCalledWith({
      name: "Personal",
      color: "green",
    });

    // Delete Personal environment via destructive confirmation dialog.
    fireEvent.click(screen.getByTestId("browser-env-delete-button"));
    await screen.findByTestId("browser-env-delete-dialog");
    fireEvent.click(screen.getByTestId("browser-env-delete-confirm"));

    await waitFor(() => {
      expect(bridge.deleteEnvironment).toHaveBeenCalledWith("personal");
    });
    await waitFor(() => {
      expect(screen.queryByTestId("browser-env-tab-personal")).toBeNull();
    });
  });

  it("previews single-domain manual cookie paste, blocks cross-domain paste, and imports cleanly", async () => {
    const bridge = createEnvBridge();
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    render(<OpenKitchenSessionsSection />);
    await screen.findByText("legacy.org");

    fireEvent.click(screen.getByTestId("browser-env-tab-work"));
    await screen.findByText("github.com");

    fireEvent.click(screen.getByTestId("browser-env-paste-cookies-button"));
    await screen.findByTestId("browser-env-cookie-import-modal");

    // Cross-domain paste shows rejection error and never renders Confirm button.
    fireEvent.change(screen.getByTestId("browser-env-cookie-domain-input"), {
      target: { value: "linear.app" },
    });
    fireEvent.change(screen.getByTestId("browser-env-cookie-text-input"), {
      target: { value: '[{"name":"a","value":"1","domain":".evil.com"}]' },
    });
    fireEvent.click(screen.getByTestId("browser-env-cookie-preview-button"));

    await screen.findByTestId("browser-env-cookie-import-error");
    expect(
      screen.queryByTestId("browser-env-cookie-confirm-button"),
    ).toBeNull();

    // Valid single-domain paste enables preview & confirm import.
    fireEvent.change(screen.getByTestId("browser-env-cookie-text-input"), {
      target: { value: "_gh_sess=abc; logged_in=yes" },
    });
    fireEvent.click(screen.getByTestId("browser-env-cookie-preview-button"));

    await screen.findByTestId("browser-env-cookie-preview-ok");
    fireEvent.click(screen.getByTestId("browser-env-cookie-confirm-button"));

    await waitFor(() => {
      expect(bridge.importCookies).toHaveBeenCalledWith({
        envId: "work",
        domain: "linear.app",
        rawText: "_gh_sess=abc; logged_in=yes",
      });
    });
    await screen.findByText("linear.app");
  });

  it("renders color-tagged environment badge on OpenKitchenViewportCard", () => {
    render(
      <OpenKitchenViewportCard
        airgapEnabled={false}
        session={{
          sessionId: "sess-1",
          state: "browsing",
          domain: "github.com",
          pageTitle: "Pull requests",
          frameSeq: 1,
          canTakeOver: true,
          interactive: false,
          isolated: true,
          browserEnvId: "work",
          browserEnvName: "Work",
          browserEnvColor: "blue",
          updatedAt: "2026-12-25T18:00:00Z",
        }}
        variant="dock"
      />,
    );
    const badge = screen.getByTestId("browser-env-badge");
    expect(badge.textContent).toContain("Work");
    expect(badge.getAttribute("data-browser-env-id")).toBe("work");
  });

  it("switches isolated preview partition in UrlPreviewPanel when selecting an environment", async () => {
    const bridge = createEnvBridge();
    const place = vi.fn(async () => undefined);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this.closest("section")
          ? DOMRect.fromRect({ x: 20, y: 60, width: 400, height: 280 })
          : DOMRect.fromRect({});
      },
    );
    const open = vi.fn(async () => undefined);
    (
      window as unknown as {
        lingerDesktop: {
          openKitchen: OpenKitchenBridgeApi;
          preview: {
            onFrameRefused: () => () => void;
            view: {
              open: typeof open;
              place: () => Promise<void>;
              hide: () => Promise<void>;
              command: () => Promise<void>;
              close: () => Promise<void>;
              onState: () => () => void;
            };
          };
        };
      }
    ).lingerDesktop = {
      openKitchen: bridge,
      preview: {
        onFrameRefused: () => () => {},
        view: {
          open,
          place,
          hide: vi.fn(async () => undefined),
          command: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          onState: () => () => {},
        },
      },
    };

    render(<UrlPreviewPanel url="https://github.com/oldwinter/linger" />);

    await waitFor(() => expect(place).toHaveBeenCalledTimes(1));
    const switcher = await screen.findByTestId("url-preview-env-switcher");
    fireEvent.click(switcher);
    const workOption = await screen.findByTestId("url-preview-env-option-work");
    fireEvent.click(workOption);

    await waitFor(() => {
      expect(open).toHaveBeenCalledWith(
        expect.any(String),
        "https://github.com/oldwinter/linger",
        "work",
      );
    });
    // A new partition creates a hidden native view even at identical bounds.
    await waitFor(() => expect(place).toHaveBeenCalledTimes(2));
    expect(place.mock.invocationCallOrder[1]).toBeGreaterThan(
      open.mock.invocationCallOrder[1]!,
    );
  });
});
