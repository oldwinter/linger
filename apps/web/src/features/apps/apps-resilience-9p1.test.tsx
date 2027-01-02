import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
  TeamHubWebSearchBackendList,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AppManageDialog } from "./app-manage-dialog";
import { ConnectedAppsPage } from "./connected-apps-page";
import { GoogleDirectOAuthSection } from "./google-direct-oauth-section";
import { WebSearchSection } from "./web-search-connectors";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ENOENT_DETAIL = "ENOENT: open /var/run/secret.sock";
const LOOPBACK_DETAIL =
  'Post "http://127.0.0.1:9400/rpc": context deadline exceeded';
const BEARER_DETAIL =
  "Upstream auth failed: Authorization: Bearer sk-ant-api03-secret123456789";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeApp(): TeamHubExternalApp {
  return {
    allows_multiple_connections: true,
    availability: "available",
    capabilities: ["proactive_reminders", "agent_tools"],
    description: "Email",
    display_name: "Gmail",
    key: "gmail",
  };
}

function makeConnection(): TeamHubExternalConnection {
  return {
    auto_reminders: false,
    created_at: "2026-12-10T00:00:00Z",
    default_write_policy: "auto",
    id: "conn_gmail_1",
    identity_label: "alice@example.com",
    provider: "gmail",
    reauthorizing: false,
    revision: 3,
    status: "active",
    updated_at: "2026-12-10T00:00:00Z",
  };
}

describe("Apps and connectors resilience (9-group P1)", () => {
  it("redacts ENOENT, loopback URL, and Bearer errors in ConnectAppStatus inside AppManageDialog while keeping clean domain copy", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/external-apps", () => ({
      apps: [makeApp()],
      provider_configured: true,
      provider_key: { can_save: true, source: "stored" },
    }));
    let attempt = 0;
    runtime.server.on("POST", "/v0/external-connections", () => {
      attempt += 1;
      if (attempt === 1) {
        return teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL);
      }
      if (attempt === 2) {
        return teamHubErrorResponse(502, "UPSTREAM_ERROR", LOOPBACK_DETAIL);
      }
      if (attempt === 3) {
        return teamHubErrorResponse(401, "UPSTREAM_AUTH", BEARER_DETAIL);
      }
      return teamHubErrorResponse(
        409,
        "CONFLICT",
        "Account connection limit reached.",
      );
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog app={makeApp()} connections={[]} onClose={vi.fn()} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "Gmail" });
    const connectBtn = await within(dialog).findByRole("button", {
      name: "Connect Gmail",
    });

    // 1. 500 ENOENT -> redacted localized fallback.
    fireEvent.click(connectBtn);
    const alert1 = await within(dialog).findByRole("alert");
    expect(alert1).toHaveTextContent("Connection could not be started.");
    expect(alert1.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    // 2. Loopback URL -> redacted localized fallback.
    await waitFor(() => expect(connectBtn).toBeEnabled());
    fireEvent.click(connectBtn);
    await waitFor(() => expect(attempt).toBe(2));
    const alert2 = await within(dialog).findByRole("alert");
    expect(alert2).toHaveTextContent("Connection could not be started.");
    expect(alert2.textContent).not.toMatch(/127\.0\.0\.1|9400/i);

    // 3. Bearer token -> redacted localized fallback.
    await waitFor(() => expect(connectBtn).toBeEnabled());
    fireEvent.click(connectBtn);
    await waitFor(() => expect(attempt).toBe(3));
    const alert3 = await within(dialog).findByRole("alert");
    expect(alert3).toHaveTextContent("Connection could not be started.");
    expect(alert3.textContent).not.toMatch(/Bearer|sk-ant-api03/i);

    // 4. Clean domain message -> preserved verbatim.
    await waitFor(() => expect(connectBtn).toBeEnabled());
    fireEvent.click(connectBtn);
    await waitFor(() => expect(attempt).toBe(4));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Account connection limit reached.",
    );
  });

  it("renders AppManageDialog without crashing when agent_display_name or sibling fields are malformed objects", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/external-apps", () => ({
      apps: [makeApp()],
      provider_configured: true,
      provider_key: { can_save: true, source: "stored" },
    }));
    runtime.server.on(
      "GET",
      "/v0/external-connections/{externalConnectionId}/agent-grants",
      () => ({
        agents: [
          {
            agent_actor_id: "actor-malformed",
            agent_display_name: { bad: true } as unknown as string,
            granted: true,
            write_policy: { bad: true } as unknown as "auto",
          },
          {
            agent_actor_id: "actor-valid",
            agent_display_name: "Research Assistant",
            granted: true,
            write_policy: "always_ask",
          },
        ],
      }),
    );

    const malformedConnection = {
      ...makeConnection(),
      default_write_policy: { bad: true } as unknown as "auto",
      identity_label: { bad: true } as unknown as string,
    };

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog
            app={makeApp()}
            connections={[malformedConnection]}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "Gmail" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Write permissions" }),
    );

    expect(await within(dialog).findByText("actor-malformed")).toBeVisible();
    expect(within(dialog).getByText("Research Assistant")).toBeVisible();
  });

  it("renders ConnectAppSetupDialog cleanly when app.key is a non-string object and provider_configured is false", async () => {
    const runtime = createTestTeamHubRuntime();
    let configured = false;
    const malformedApp: TeamHubExternalApp = {
      ...makeApp(),
      display_name: "Custom App",
      key: { bad: true } as unknown as TeamHubExternalApp["key"],
      logo_url: { bad: true } as unknown as string,
    };
    runtime.server.on("GET", "/v0/external-apps", () => ({
      apps: [malformedApp],
      provider_configured: configured,
      provider_key: { can_save: true, source: configured ? "stored" : "none" },
    }));
    runtime.server.on("PUT", "/v0/external-apps/provider-key", () => {
      configured = true;
      return { configured: true, source: "stored" };
    });

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog
            app={malformedApp}
            connections={[]}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const manageDialog = screen.getByRole("dialog", { name: "Custom App" });
    const connectBtn = await within(manageDialog).findByRole("button", {
      name: "Connect Custom App",
    });

    // Opening Connect with provider_configured: false opens ConnectAppSetupDialog
    // (key setup branch) without throwing TypeError in AppLogoTile.
    fireEvent.click(connectBtn);
    const setupDialog = await screen.findByRole("dialog", {
      name: "Connect Custom App",
    });
    expect(setupDialog).toBeVisible();
    expect(
      within(setupDialog).getByLabelText("Composio API key"),
    ).toBeVisible();

    // Saving the key transitions ConnectAppSetupDialog in place to the configured
    // Connect confirmation branch, which must also render cleanly without throwing.
    fireEvent.change(within(setupDialog).getByLabelText("Composio API key"), {
      target: { value: "cmp_live_test_key_123" },
    });
    fireEvent.click(
      within(setupDialog).getByRole("button", { name: "Save key" }),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Connect Custom App",
    });
    expect(
      await within(confirmDialog).findByRole("button", {
        name: "Connect Custom App",
      }),
    ).toBeVisible();
  });

  it("redacts ENOENT when GET /v0/external-apps fails on ConnectedAppsPage", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/external-apps", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );
    runtime.server.on("GET", "/v0/external-connections", () => ({
      connections: [],
    }));

    render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/apps"]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route element={<ConnectedAppsPage />} path="/t/:tenantId/apps" />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Connectors are unavailable.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("redacts ENOENT across WebSearchSection list, remove key, and default mutations", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("DELETE", "/v0/web-search/backends/{backend}/key", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );
    runtime.server.on("PUT", "/v0/web-search/default", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    // 1. List query error -> redacted localized fallback.
    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WebSearchSection
            backends={[]}
            heading
            list={
              {
                data: undefined,
                error: new Error(ENOENT_DETAIL),
                isPending: false,
                refetch: vi.fn(),
              } as never
            }
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const listAlert = screen.getByRole("alert");
    expect(listAlert).toHaveTextContent("Connectors are unavailable.");
    expect(listAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    cleanup();

    // 2. Remove key and Make default errors -> redacted localized fallbacks.
    const backend = {
      commands: ["search" as const],
      description: "Web search",
      filters: [],
      id: "tavily" as const,
      key_state: "verified" as const,
      keyless: false,
      max_limit: 20,
      max_sites: 5,
      name: "Tavily",
      official_key_check: true,
      status: "ready" as const,
      tier: "key" as const,
    };
    const listData: TeamHubWebSearchBackendList = {
      backends: [backend],
      can_save_keys: true,
      default_open: "direct",
    };

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WebSearchSection
            backends={[backend]}
            heading
            list={
              {
                data: listData,
                error: null,
                isPending: false,
                refetch: vi.fn(),
              } as never
            }
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Tavily" }));
    const dialog = await screen.findByRole("dialog", { name: "Tavily" });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make default" }),
    );
    const defaultAlert = await within(dialog).findByRole("alert");
    expect(defaultAlert).toHaveTextContent("Connection action failed.");
    expect(defaultAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove key" }));
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Remove Tavily API key?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove key" }),
    );
    const removeAlert = await within(confirmDialog).findByRole("alert");
    expect(removeAlert).toHaveTextContent("Connection action failed.");
    expect(removeAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("redacts ENOENT on GoogleDirectOAuthSection load, save, disconnect, and last_error", async () => {
    const runtime = createTestTeamHubRuntime();
    let getMode: "enoent" | "valid" = "enoent";
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => {
        if (getMode === "enoent") {
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            ENOENT_DETAIL,
          );
        }
        return {
          account_email: "alice@example.com",
          auth_mode: "direct_oauth",
          available_scopes: [
            { access: "read", key: "gmail.readonly" },
            { access: "read", key: "calendar.readonly" },
          ],
          client_id: "google-client-123",
          client_secret_configured: true,
          configured: true,
          connected: true,
          last_error: ENOENT_DETAIL,
          loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth/callback",
          scopes: ["gmail.readonly"],
          services: [],
          status: "error",
          storage_available: true,
          token_healthy: false,
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    // 1. GET load failure -> redacted localized fallback.
    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <GoogleDirectOAuthSection tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    cleanup();

    // 2. Loaded with unsafe last_error + save & disconnect 500 ENOENT -> all redacted.
    getMode = "valid";
    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <GoogleDirectOAuthSection tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const lastErrorAlert = await screen.findByRole("alert");
    expect(lastErrorAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    fireEvent.click(screen.getByRole("button", { name: /Configure/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Save credentials" }),
    );
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.length).toBeGreaterThanOrEqual(2);
      for (const alert of alerts) {
        expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
      }
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Direct OAuth" }),
    );
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Disconnect Direct OAuth",
      }),
    );
    const disconnectAlert = await within(confirmDialog).findByRole("alert");
    expect(disconnectAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });
});
