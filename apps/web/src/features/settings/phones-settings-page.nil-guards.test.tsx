import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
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
});
