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
import { setLanguage } from "@/i18n/language";
import zhCnShard from "@/i18n/locales/lingerx/browser-env-lingerx.zh-CN.json";
import { getBrowserEnvColorStyle } from "./browser-env-colors";
import { browserEnvMessages } from "./browser-env-lingerx.messages";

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

  afterEach(async () => {
    cleanup();
    resetOpenKitchenStoreForTests();
    delete (window as OpenKitchenWindow).lingerDesktop;
    await act(() => setLanguage("en"));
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

  it.each([
    ["BROWSER_ENV_NOT_FOUND", "default"],
    ["PREVIEW_PARTITION_CLEAR_FAILED", "work"],
    ["ENV_STOP_FAILED", "work"],
  ] as const)(
    "keeps the selected tab and sites in sync on %s",
    async (code, selected) => {
      const bridge = createEnvBridge();
      const snapshot = await bridge.listEnvironments!();
      vi.mocked(bridge.deleteEnvironment!).mockResolvedValueOnce({
        ok: false,
        code,
        ...(code === "BROWSER_ENV_NOT_FOUND"
          ? {
              snapshot: {
                ...snapshot,
                environments: snapshot.environments.filter(
                  (env) => env.isDefault,
                ),
              },
            }
          : {}),
      });
      (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };
      render(<OpenKitchenSessionsSection />);
      fireEvent.click(await screen.findByTestId("browser-env-tab-work"));
      await screen.findByText("github.com");
      fireEvent.click(screen.getByTestId("browser-env-delete-button"));
      const dialog = await screen.findByTestId("browser-env-delete-dialog");
      fireEvent.click(within(dialog).getByTestId("browser-env-delete-confirm"));
      await within(dialog).findByRole("alert");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(
        screen
          .getByTestId(`browser-env-tab-${selected}`)
          .getAttribute("aria-selected"),
      ).toBe("true");
      expect(bridge.listProfileSites).toHaveBeenLastCalledWith(selected);
      const work = selected === "work";
      await screen.findByText(work ? "github.com" : "legacy.org");
      expect(screen.queryByText(work ? "legacy.org" : "github.com")).toBeNull();
    },
  );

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

  it("localizes daemon/IPC error codes and cookie format labels in zh-CN without raw English strings", async () => {
    // 100% key symmetry between English messages and zh-CN shard.
    const enKeys = Object.keys(browserEnvMessages).sort();
    const zhKeys = Object.keys(zhCnShard.browserEnv).sort();
    expect(zhKeys).toEqual(enKeys);

    await act(() => setLanguage("zh-CN"));
    const bridge = createEnvBridge();
    vi.mocked(bridge.createEnvironment!).mockResolvedValueOnce({
      ok: false,
      code: "ENV_LIMIT_REACHED",
      error: "RAW_ENGLISH_LIMIT_ERROR",
    });
    vi.mocked(bridge.deleteEnvironment!).mockResolvedValueOnce({
      ok: false,
      code: "ENV_STOP_FAILED",
      error: "RAW_ENGLISH_STOP_ERROR",
    });
    vi.mocked(bridge.importCookies!).mockResolvedValueOnce({
      ok: false,
      code: "PREVIEW_COOKIE_WRITE_FAILED",
      error: "RAW_ENGLISH_ELECTRON_WRITE_ERROR",
    });
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    render(<OpenKitchenSessionsSection />);
    await screen.findByText("legacy.org");

    // 1. Create env failure maps ENV_LIMIT_REACHED -> errorLimitReached in zh-CN.
    fireEvent.click(screen.getByTestId("browser-env-add-button"));
    fireEvent.change(screen.getByTestId("browser-env-name-input"), {
      target: { value: "Overflow" },
    });
    fireEvent.click(screen.getByTestId("browser-env-save-button"));
    const formError = await screen.findByTestId("browser-env-form-error");
    expect(formError.textContent).toBe(zhCnShard.browserEnv.errorLimitReached);
    expect(formError.textContent).not.toContain("RAW_ENGLISH_LIMIT_ERROR");

    fireEvent.click(
      within(screen.getByTestId("browser-env-edit-form")).getByRole("button", {
        name: zhCnShard.browserEnv.cancel,
      }),
    );

    // 2. Delete env failure maps ENV_STOP_FAILED in zh-CN.
    fireEvent.click(screen.getByTestId("browser-env-tab-work"));
    await screen.findByText("github.com");
    fireEvent.click(screen.getByTestId("browser-env-delete-button"));
    await screen.findByTestId("browser-env-delete-dialog");
    fireEvent.click(screen.getByTestId("browser-env-delete-confirm"));
    const delDialog = screen.getByTestId("browser-env-delete-dialog");
    await waitFor(() => {
      expect(within(delDialog).getByRole("alert").textContent).toBe(
        zhCnShard.browserEnv.errorEnvStopFailed,
      );
    });
    expect(delDialog.textContent).not.toContain("RAW_ENGLISH_STOP_ERROR");
    fireEvent.click(
      within(delDialog).getByRole("button", {
        name: zhCnShard.browserEnv.cancel,
      }),
    );

    // 3. Cookie modal maps COOKIE_DOMAIN_MISMATCH, format label, and PREVIEW_COOKIE_WRITE_FAILED.
    fireEvent.click(screen.getByTestId("browser-env-paste-cookies-button"));
    await screen.findByTestId("browser-env-cookie-import-modal");
    fireEvent.change(screen.getByTestId("browser-env-cookie-domain-input"), {
      target: { value: "linear.app" },
    });
    fireEvent.change(screen.getByTestId("browser-env-cookie-text-input"), {
      target: { value: '[{"name":"a","value":"1","domain":".evil.com"}]' },
    });
    fireEvent.click(screen.getByTestId("browser-env-cookie-preview-button"));
    const mismatchErr = await screen.findByTestId(
      "browser-env-cookie-import-error",
    );
    expect(mismatchErr.textContent).toContain("evil.com");
    expect(mismatchErr.textContent).not.toContain("Blocked:");

    fireEvent.change(screen.getByTestId("browser-env-cookie-text-input"), {
      target: { value: "_gh_sess=abc; logged_in=yes" },
    });
    fireEvent.click(screen.getByTestId("browser-env-cookie-preview-button"));
    const previewOk = await screen.findByTestId(
      "browser-env-cookie-preview-ok",
    );
    expect(previewOk.textContent).toContain(zhCnShard.browserEnv.formatHeader);
    expect(previewOk.textContent).not.toContain("(header)");

    fireEvent.click(screen.getByTestId("browser-env-cookie-confirm-button"));
    const writeErr = await screen.findByTestId(
      "browser-env-cookie-import-error",
    );
    expect(writeErr.textContent).toBe(
      zhCnShard.browserEnv.errorPreviewCookieWriteFailed,
    );
    expect(writeErr.textContent).not.toContain(
      "RAW_ENGLISH_ELECTRON_WRITE_ERROR",
    );
  });

  it("enforces WAI-ARIA tablist/menu structure, keyboard navigation, and >=28px swatch touch targets", async () => {
    const bridge = createEnvBridge();
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    render(<OpenKitchenSessionsSection />);
    await screen.findByText("legacy.org");

    // Add button must sit OUTSIDE role="tablist", and every child inside tablist is a tab with aria-controls.
    const tablist = screen.getByRole("tablist");
    const addBtn = screen.getByTestId("browser-env-add-button");
    expect(tablist.contains(addBtn)).toBe(false);
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      expect(tab.getAttribute("aria-controls")).toBe("browser-env-sites-panel");
    }
    expect(screen.getByRole("tabpanel").id).toBe("browser-env-sites-panel");
    expect(screen.getByTestId("browser-env-manage-hint")).not.toBeNull();

    // ArrowRight switches from Default to Work and moves focus.
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    await screen.findByText("github.com");
    expect(document.activeElement).toBe(tabs[1]);

    // Color swatches in create modal have >= 36px touch targets (size-9) and arrow-key support.
    fireEvent.click(addBtn);
    const blueRadio = await screen.findByTestId("browser-env-color-blue");
    const greenRadio = screen.getByTestId("browser-env-color-green");
    expect(blueRadio.className).toContain("size-9");
    blueRadio.focus();
    fireEvent.keyDown(blueRadio, { key: "ArrowRight" });
    expect(greenRadio.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(greenRadio);
    cleanup();

    // BrowserEnvSwitcher menu keeps prose outside role="menu" and supports ArrowDown/Escape.
    const onChange = vi.fn();
    const { BrowserEnvSwitcher } = await import("./browser-env-switcher");
    render(<BrowserEnvSwitcher envId="default" onChange={onChange} />);
    const trigger = await screen.findByTestId("url-preview-env-switcher");
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    expect(menu.querySelector("p")).toBeNull();
    const menuItems = within(menu).getAllByRole("menuitemradio");
    expect(menuItems).toHaveLength(2);
    expect(within(menu).getByRole("separator")).not.toBeNull();
    expect(within(menu).getByRole("menuitem")).not.toBeNull();

    expect(document.activeElement).toBe(menuItems[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(menuItems[1]);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
  });
});
