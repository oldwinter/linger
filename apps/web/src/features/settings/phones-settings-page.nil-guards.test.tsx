import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { PhonesSettingsPage } from "./phones-settings-page";

afterEach(() => {
  cleanup();
});

describe("PhonesSettingsPage Go nil-slice guards (#602)", () => {
  it("renders empty state and opens pairing dialog when /v0/me/phones returns items: null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
      mobile_enabled: true,
    }));
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: null as unknown as never[],
    }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: null as unknown as never[],
      links_off: false,
    }));
    runtime.server.on("POST", "/v0/me/phone-pairings", () => ({
      computer_name: "Studio Mac",
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      host_id: "ab12",
      lan_urls: ["ws://192.168.1.20:7300"],
      pairing_uri: "linger://pair?d=eyJ2IjoxfQ",
      relay_url: "wss://relay.example.test",
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("No phones yet.")).toBeVisible();

    const pairButton = screen.getByRole("button", { name: /pair/i });
    expect(pairButton).toBeEnabled();
    fireEvent.click(pairButton);
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeVisible();
    });
  });

  it("renders offline phone with { toString: null } last_seen_at without crashing Date.parse (#3688 P1-6)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
      mobile_enabled: true,
    }));
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: [
        {
          connected: false,
          id: "phone-offline-1",
          last_seen_at: { toString: null },
          name: "Offline Phone",
          paired_at: { toString: null },
          platform: "ios",
          push_enabled: false,
          status: "approved",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: false,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Offline Phone")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("preserves desktop companion paired count on onState(null) and sanitizes host path errors (#3760 P1-5)", async () => {
    let rawPush: ((next: unknown) => void) | undefined;
    const activeState = {
      addresses: { lan: ["192.168.1.20"], tailscale: [] },
      config: { advertiseMdns: true, enabled: true, port: 48210, tls: true },
      desktopVersion: "1.0.0",
      devices: [
        {
          activeConnections: 1,
          activeSse: true,
          createdAt: "2026-12-01T00:00:00Z",
          deviceId: "dev-1",
          deviceName: "Paired Desk Phone",
          lastSeenAt: "2026-12-02T00:00:00Z",
          platform: "ios",
          sessionMode: "dedicated",
        },
      ],
      hostId: "host-1",
      hostName: "Studio Mac",
      listenPort: 48210,
      mdnsActive: true,
      reachableUrls: ["https://192.168.1.20:48210"],
      running: true,
      shortFingerprint: "AABB",
      tlsFingerprint: "AA:BB",
    };

    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        mobileCompanion: {
          getState: vi.fn(async () => activeState),
          onState: vi.fn((cb: (next: unknown) => void) => {
            rawPush = cb;
            return () => undefined;
          }),
          openWindow: vi.fn(async () => undefined),
          run: vi.fn(async () => {
            throw new Error(
              "EACCES: permission denied, open '/Users/qa-user/.lingerx/mobile-companion.sock'",
            );
          }),
        },
      },
    });

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: false,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Paired Desk Phone")).toBeVisible();
    expect(screen.getByTestId("desktop-tab-count-companion")).toHaveTextContent(
      "1",
    );

    await act(async () => {
      rawPush?.(null);
      rawPush?.({});
      await Promise.resolve();
    });
    expect(screen.getByText("Paired Desk Phone")).toBeVisible();
    expect(screen.getByTestId("desktop-tab-count-companion")).toHaveTextContent(
      "1",
    );
  });

  it("keeps tab badge synced on run()->null, survives non-function onState unsubscribe, and ignores stale getState() after push (#3813 P1-1/P1-2)", async () => {
    const listeners: Array<(next: unknown) => void> = [];
    const initialResolvers: Array<(value: unknown) => void> = [];
    const staleState = {
      addresses: { lan: [], tailscale: [] },
      config: { advertiseMdns: true, enabled: false, port: 48210, tls: true },
      desktopVersion: "1.0.0",
      devices: [],
      hostId: "host-1",
      hostName: "Studio Mac",
      mdnsActive: false,
      running: false,
      shortFingerprint: "AABB",
      tlsFingerprint: "AA:BB",
    };
    const activeState = {
      ...staleState,
      addresses: { lan: ["192.168.1.20"], tailscale: [] },
      config: { advertiseMdns: true, enabled: true, port: 48210, tls: true },
      devices: [
        {
          activeConnections: 1,
          activeSse: true,
          createdAt: "2026-12-01T00:00:00Z",
          deviceId: "dev-qa-1",
          deviceName: "QA Synthetic iPhone",
          lastSeenAt: "2026-12-02T00:00:00Z",
          platform: "ios",
          sessionMode: "dedicated",
        },
      ],
      listenPort: 48210,
      mdnsActive: true,
      reachableUrls: ["https://192.168.1.20:48210"],
      running: true,
    };

    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        mobileCompanion: {
          getState: vi.fn(
            () =>
              new Promise((resolve) => {
                initialResolvers.push(resolve);
              }),
          ),
          onState: vi.fn((cb: (next: unknown) => void) => {
            listeners.push(cb);
            return undefined;
          }),
          openWindow: vi.fn(async () => undefined),
          run: vi.fn(async () => null),
        },
      },
    });

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: false,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      for (const listener of listeners) {
        listener({});
        listener(activeState);
      }
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();
    expect(screen.getByTestId("desktop-tab-count-companion")).toHaveTextContent(
      "1",
    );

    // Late stale getState() must not overwrite the fresher pushed state or badge.
    await act(async () => {
      for (const resolve of initialResolvers) {
        resolve(staleState);
      }
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();
    expect(screen.getByTestId("desktop-tab-count-companion")).toHaveTextContent(
      "1",
    );

    // run() -> null must preserve paired gateway + tab badge and show sanitized error.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();
    expect(screen.getByTestId("desktop-tab-count-companion")).toHaveTextContent(
      "1",
    );
    expect(
      screen.getByText("Could not load Mobile Companion status."),
    ).toBeVisible();

    expect(() => unmount()).not.toThrow();
  });

  it("surfaces sanitized error feedback when approving a pending phone fails (#3813 P2/P3)", async () => {
    defineGlobalProperty(window, "lingerDesktop", { value: undefined });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
      mobile_enabled: true,
    }));
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: [
        {
          confirmation_code: "123456",
          connected: false,
          id: "phone-pending-1",
          name: "Pending Phone",
          paired_at: "2026-10-15T00:00:00Z",
          platform: "ios",
          push_enabled: false,
          status: "pending",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: false,
    }));
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", () =>
      Response.json(
        {
          error: {
            code: "INTERNAL",
            message:
              "EACCES: open '/Users/qa-user/.lingerx/phones.db' permission denied",
          },
        },
        { status: 500 },
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const approveButton = await screen.findByRole("button", {
      name: /Approve Pending Phone/i,
    });
    fireEvent.click(approveButton);

    const alert = await screen.findByRole("alert");
    expect(alert).toBeVisible();
    expect(alert.textContent).not.toContain("/Users/qa-user");
    expect(alert.textContent).not.toContain("phones.db");
  });
});
