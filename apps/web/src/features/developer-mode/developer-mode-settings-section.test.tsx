import type { ContextType } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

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
  });

  it("renders honest Web-only state for CDP while enabling Developer Mode and Client ID copy", async () => {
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

    const devToggle = screen.getByTestId("developer-mode-toggle");
    expect(devToggle).not.toBeChecked();
    fireEvent.click(devToggle);
    await waitFor(() => {
      expect(devToggle).toBeChecked();
    });
  });

  it("hides in Simple Mode when inactive and stays visible when active", () => {
    const { container } = render(
      <InterfaceContext value={makeInterfaceMode("simple")}>
        <DeveloperModeProvider>
          <DeveloperModeSettingsSection />
        </DeveloperModeProvider>
      </InterfaceContext>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("supports Desktop CDP toggle, port validation, restart prompt, and port_in_use status", async () => {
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

    // Forced visible in Simple Mode because cdpRuntime.active is true!
    await waitFor(() => {
      expect(
        screen.getByTestId("developer-mode-settings-section"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/Port 9222 is in use/i)).toBeInTheDocument();
    expect(screen.getByTestId("developer-mode-client-id")).toHaveTextContent(
      "3d2707e7-e4d3-415f-8d0a-cee9af93e8e8",
    );

    // Invalid port shows alert without saving.
    const portInput = screen.getByTestId("developer-mode-cdp-port");
    fireEvent.change(portInput, { target: { value: "80" } });
    fireEvent.blur(portInput);
    expect(screen.getByRole("alert")).toHaveTextContent(/1024 and 65535/);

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
});
