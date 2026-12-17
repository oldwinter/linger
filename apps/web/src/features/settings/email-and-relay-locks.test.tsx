import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountProfileHero } from "./account-profile-hero";
import { ChangeAccountDialog } from "./change-account-dialog";
import { AwayFromWifiSection } from "./relay-nodes-section";

describe("AccountProfileHero, ChangeAccountDialog, and AwayFromWifiSection [null] & double-click locks (#1767 / #1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders AccountProfileHero safely when identity.actors contains null", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/me", () => ({
      account: runtime.seed.identity.account,
      actors: [null],
      tenants: [runtime.seed.tenant],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AccountProfileHero
            account={{
              bio: "",
              bio_user_managed: false,
              email: "owner@example.com",
              name: "Owner",
              name_user_managed: false,
              organization: "",
              organization_user_managed: false,
            }}
            client={runtime.client}
            onChangeAccountClick={vi.fn()}
            onChangePasswordClick={vi.fn()}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Owner")).toBeInTheDocument();
  });

  it("locks ChangeAccountDialog against same-frame duplicate email change submissions", async () => {
    let resolveChange!: (value: { email: string }) => void;
    const changeEmailSpy = vi.fn(
      () =>
        new Promise<{ email: string }>((resolve) => {
          resolveChange = resolve;
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ChangeAccountDialog
          changeEmail={changeEmailSpy}
          currentEmail="old@example.com"
          isDefaultEmail={false}
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const emailInput = screen.getByLabelText(/New sign-in email/i);
    const passwordInput = screen.getByLabelText(/Current password/i);
    fireEvent.change(emailInput, { target: { value: "new@example.com" } });
    fireEvent.change(passwordInput, { target: { value: "secret-pass" } });

    const submitBtn = screen.getByRole("button", { name: /Save/i });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(changeEmailSpy).toHaveBeenCalledTimes(1));
    resolveChange({ email: "new@example.com" });
  });

  it("handles [null] relay items and locks AwayFromWifiSection relay toggle to 1x PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      enabled: true,
      items: [
        null,
        {
          connected: true,
          enabled: true,
          id: "relay-1",
          url: "wss://relay.example.com",
        },
      ],
      links_off: false,
      tailscale_addresses: [],
    }));

    let resolvePatch!: (value: unknown) => void;
    const patchSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );
    runtime.server.on("PATCH", "/v0/mobile/relays", patchSpy);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AwayFromWifiSection />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const relaySwitch = await screen.findByRole("switch");
    fireEvent.click(relaySwitch);
    fireEvent.click(relaySwitch);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    resolvePatch({
      enabled: false,
      items: [{ connected: false, enabled: false, id: "relay-1" }],
      links_off: false,
      tailscale_addresses: [],
    });
  });
});
