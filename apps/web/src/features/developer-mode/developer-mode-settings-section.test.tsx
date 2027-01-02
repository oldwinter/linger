import type { ContextType } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DeveloperModeProvider } from "./developer-mode-context";
import { DeveloperModeSettingsSection } from "./developer-mode-settings-section";
import { resetDeveloperModeStoreForTest } from "./developer-mode-store";

type InterfaceContextValue = NonNullable<ContextType<typeof InterfaceContext>>;

function makeInterfaceMode(mode: "simple" | "expert"): InterfaceContextValue {
  return {
    mode,
    simple: mode === "simple",
    preview: false,
    choose: vi.fn(),
    explore: vi.fn(),
    returnToChat: vi.fn(),
    inChat: false,
    direct: false,
    openSearch: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    busy: false,
    rooms: [],
    pending: 0,
  } as unknown as InterfaceContextValue;
}

describe("DeveloperModeSettingsSection", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
    resetLanguageForTest();
  });

  it("renders honest Web-only state for CDP and gates Debug Panel Open button behind Developer Mode (P1-9)", async () => {
    render(
      <InterfaceContext value={makeInterfaceMode("expert")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );

    expect(
      screen.getByTestId("developer-mode-settings-section"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/only available in LingerX Desktop/i),
    ).toBeInTheDocument();
    expect(screen.getByTestId("developer-mode-cdp-toggle")).toBeDisabled();
    expect(screen.getByTestId("developer-mode-cdp-port")).toBeDisabled();

    // P1-9: Debug panel Open button is disabled until Developer Mode is enabled.
    const openDebugBtn = screen.getByTestId("developer-mode-open-debug-panel");
    expect(openDebugBtn).toBeDisabled();
    expect(
      screen.getByText(/Available when developer mode is enabled/i),
    ).toBeInTheDocument();

    const devToggle = screen.getByTestId("developer-mode-toggle");
    expect(devToggle).not.toBeChecked();
    fireEvent.click(devToggle);
    await waitFor(() => {
      expect(devToggle).toBeChecked();
      expect(openDebugBtn).toBeEnabled();
    });
  });

  it("hides in Simple Mode when inactive and stays visible on Desktop IPC failure with Retry (P1-10)", async () => {
    const { container, unmount } = render(
      <InterfaceContext value={makeInterfaceMode("simple")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );
    expect(container).toBeEmptyDOMElement();
    unmount();

    resetDeveloperModeStoreForTest();
    const getState = vi.fn().mockRejectedValueOnce(new Error("IPC down"));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState,
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    render(
      <InterfaceContext value={makeInterfaceMode("simple")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("developer-mode-load-error"),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
  });

  it("supports Desktop CDP toggle, 1024-65534 port validation, restart prompt, and accurate status badges (P0-1, P1-2)", async () => {
    const listeners = new Set<(next: unknown) => void>();
    const state = {
      enabled: false,
      cdpEnabled: false,
      cdpPort: 9222,
      savedCdpAddress: "127.0.0.1:9222",
      clientId: "3d2707e7-e4d3-415f-8d0a-cee9af93e8e8",
      cdpRuntime: {
        active: true,
        host: "127.0.0.1" as const,
        port: 9222,
        address: "127.0.0.1:9222",
        source: "config" as const,
        bindState: "port_in_use" as const,
      },
      restartRequired: false,
      devToolsAvailable: true,
    };
    const restartApp = vi.fn(async () => true);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      about: { restartApp },
      developerMode: {
        getState: vi.fn(async () => ({ ...state })),
        update: vi.fn(
          async (patch: {
            enabled?: boolean;
            cdpEnabled?: boolean;
            cdpPort?: number;
          }) => {
            Object.assign(state, patch);
            state.savedCdpAddress = `127.0.0.1:${state.cdpPort}`;
            state.restartRequired = true;
            for (const fn of listeners) fn({ ...state });
            return { ...state };
          },
        ),
        onState: (cb: (next: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    render(
      <InterfaceContext value={makeInterfaceMode("simple")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("developer-mode-settings-section"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/Port 9222 is in use/i)).toBeInTheDocument();
    expect(screen.getByTestId("developer-mode-client-id")).toHaveTextContent(
      "3d2707e7-e4d3-415f-8d0a-cee9af93e8e8",
    );

    // Invalid port 65535 shows 1024-65534 validation error without saving.
    const portInput = screen.getByTestId("developer-mode-cdp-port");
    fireEvent.change(portInput, { target: { value: "65535" } });
    fireEvent.blur(portInput);
    expect(screen.getByRole("alert")).toHaveTextContent(/1024 and 65534/);

    // Valid port saves and surfaces restart banner with Restart LingerX button.
    fireEvent.change(portInput, { target: { value: "9333" } });
    fireEvent.keyDown(portInput, { key: "Enter" });
    await waitFor(() => {
      expect(
        screen.getByTestId("developer-mode-cdp-restart-banner"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Restart LingerX/i }));
    await waitFor(() => {
      expect(restartApp).toHaveBeenCalledTimes(1);
    });
  });

  it("displays platform-accurate CLI override exit instructions (P2-1)", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(async () => ({
          enabled: true,
          cdpEnabled: false,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "desktop-cli-uuid",
          cdpRuntime: {
            active: true,
            host: "127.0.0.1" as const,
            port: 9229,
            address: "127.0.0.1:9229",
            source: "cli" as const,
            bindState: "listening" as const,
            cliPort: 9229,
            cliOverrideExitHint: "relaunch_without_cli" as const,
          },
          restartRequired: false,
          devToolsAvailable: true,
        })),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    render(
      <InterfaceContext value={makeInterfaceMode("expert")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("developer-mode-cdp-cli-banner"),
      ).toHaveTextContent(/Quit and relaunch LingerX without that flag/i);
    });
  });

  it("renders cleanly without crashing on { cdpRuntime: null } and sync bridge throws in en and zh-CN (#3748 P1-D)", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(async () => ({
          enabled: true,
          cdpEnabled: false,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "desktop-null-cdp-uuid",
          cdpRuntime: null,
          restartRequired: false,
          devToolsAvailable: true,
        })),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    const { unmount } = render(
      <InterfaceContext value={makeInterfaceMode("expert")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("developer-mode-client-id")).toHaveTextContent(
        "desktop-null-cdp-uuid",
      );
    });
    expect(screen.getByTestId("developer-mode-toggle")).toBeChecked();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText(zhCN.developerMode.sectionTitle)).toBeVisible();
    unmount();

    // Sync throws on getState and onState degrade cleanly to Retry banner in zh-CN and en.
    resetDeveloperModeStoreForTest();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(() => {
          throw new Error("sync getState boom");
        }),
        update: vi.fn(),
        onState: vi.fn(() => {
          throw new Error("sync onState boom");
        }),
        openDevTools: vi.fn(),
      },
    };

    render(
      <InterfaceContext value={makeInterfaceMode("simple")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("developer-mode-load-error")).toHaveTextContent(
        zhCN.developerMode.desktopLoadError,
      );
    });
    await act(async () => {
      await setLanguage("en");
    });
    expect(screen.getByRole("button", { name: /Retry/i })).toBeVisible();
  });

  it("deduplicates same-frame Restart LingerX clicks and shows localized alert on failure without leaking raw error (#3748 R2 P3)", async () => {
    let rejectFirstRestart!: (reason: unknown) => void;
    let callCount = 0;
    const restartApp = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<boolean>((_, reject) => {
          rejectFirstRestart = reject;
        });
      }
      throw new Error("raw-sync-secret-restart-error");
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      about: { restartApp },
      developerMode: {
        getState: vi.fn(async () => ({
          enabled: true,
          cdpEnabled: true,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "desktop-restart-test-uuid",
          cdpRuntime: {
            active: false,
            host: "127.0.0.1" as const,
            source: "disabled" as const,
            bindState: "inactive" as const,
          },
          restartRequired: true,
          devToolsAvailable: true,
        })),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    const { unmount } = render(
      <InterfaceContext value={makeInterfaceMode("expert")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );

    const restartBtn = await screen.findByRole("button", {
      name: /Restart LingerX/i,
    });

    // Same-frame double-click invokes about.restartApp() strictly 1x.
    fireEvent.click(restartBtn);
    fireEvent.click(restartBtn);
    expect(restartApp).toHaveBeenCalledTimes(1);

    // Rejection unlocks the button and surfaces a safe localized alert without raw error leakage.
    await act(async () => {
      rejectFirstRestart(new Error("raw-async-secret-restart-error"));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Restart LingerX/i }),
      ).toBeEnabled();
    });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Could not save developer mode setting/i);
    expect(document.body.textContent).not.toContain(
      "raw-async-secret-restart-error",
    );

    // Synchronous throw also unlocks cleanly and never leaks raw error text.
    fireEvent.click(screen.getByRole("button", { name: /Restart LingerX/i }));
    await waitFor(() => {
      expect(restartApp).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("button", { name: /Restart LingerX/i }),
      ).toBeEnabled();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Could not save developer mode setting/i,
    );
    expect(document.body.textContent).not.toContain(
      "raw-sync-secret-restart-error",
    );
    unmount();

    // Unmounting while restartApp() is pending produces 0 React state-update warnings.
    resetDeveloperModeStoreForTest();
    let rejectAfterUnmount!: (reason: unknown) => void;
    const pendingRestart = vi.fn(
      () =>
        new Promise<boolean>((_, reject) => {
          rejectAfterUnmount = reject;
        }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      about: { restartApp: pendingRestart },
      developerMode: {
        getState: vi.fn(async () => ({
          enabled: true,
          cdpEnabled: true,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "desktop-restart-unmount-uuid",
          cdpRuntime: {
            active: false,
            host: "127.0.0.1" as const,
            source: "disabled" as const,
            bindState: "inactive" as const,
          },
          restartRequired: true,
          devToolsAvailable: true,
        })),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const rendered = render(
        <InterfaceContext value={makeInterfaceMode("expert")}>
          <DeveloperModeProvider>
            <DeveloperModeSettingsSection />
          </DeveloperModeProvider>
        </InterfaceContext>,
      );
      const btn = await screen.findByRole("button", {
        name: /Restart LingerX/i,
      });
      fireEvent.click(btn);
      expect(pendingRestart).toHaveBeenCalledTimes(1);
      rendered.unmount();
      rejectAfterUnmount(new Error("unmounted-restart-fail"));
      await Promise.resolve();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
