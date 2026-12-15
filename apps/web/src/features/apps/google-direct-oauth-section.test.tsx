import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  GoogleDirectOAuthSection,
  matchesGoogleDirectQuery,
} from "./google-direct-oauth-section";

afterEach(() => {
  resetLanguageForTest();
});

type GoogleDirectConfig = components["schemas"]["GoogleDirectOAuthConfigView"];

const AVAILABLE_SCOPES: GoogleDirectConfig["available_scopes"] = [
  {
    access: "read",
    description: "Read Gmail messages, threads, and profile metadata",
    key: "gmail.readonly",
    service: "gmail",
    uri: "https://www.googleapis.com/auth/gmail.readonly",
  },
  {
    access: "write",
    description: "Create and update Gmail drafts",
    key: "gmail.compose",
    service: "gmail",
    uri: "https://www.googleapis.com/auth/gmail.compose",
  },
  {
    access: "read",
    description: "Read Google Calendar calendars and events",
    key: "calendar.readonly",
    service: "google_calendar",
    uri: "https://www.googleapis.com/auth/calendar.readonly",
  },
  {
    access: "write",
    description: "Create or modify Google Calendar events",
    key: "calendar.events",
    service: "google_calendar",
    uri: "https://www.googleapis.com/auth/calendar.events",
  },
  {
    access: "read",
    description: "Search, inspect, download, and export Google Drive files",
    key: "drive.readonly",
    service: "googledrive",
    uri: "https://www.googleapis.com/auth/drive.readonly",
  },
  {
    access: "write",
    description: "Access and create per-file Google Drive items",
    key: "drive.file",
    service: "googledrive",
    uri: "https://www.googleapis.com/auth/drive.file",
  },
];

function renderSection(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  tenantId = runtime.seed.tenant.id,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={[`/t/${tenantId}/apps`]}>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <GoogleDirectOAuthSection tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("GoogleDirectOAuthSection", () => {
  it("shows Composio vs Direct OAuth coexistence, saves write-only secret without echoing, and disconnects", async () => {
    const runtime = createTestTeamHubRuntime();
    const syntheticSecret = ["ui", "client", "sec", "8899"].join("-");
    let currentState: GoogleDirectConfig = {
      auth_mode: "composio",
      available_scopes: AVAILABLE_SCOPES,
      client_secret_configured: false,
      configured: false,
      connected: false,
      guardrails: {
        always_allow_permitted: false,
        calendar_mutation_tier: "confirm_strict",
        draft_sha256_lock_required: true,
        drive_share_tier: "confirm_strict",
        send_email_tier: "confirm_strict",
      },
      loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
      scopes: [],
      services: [
        {
          composio_connected: true,
          direct_oauth_enabled: false,
          effective_auth_mode: "composio",
          scopes: [],
          service: "gmail",
        },
        {
          composio_connected: false,
          direct_oauth_enabled: false,
          effective_auth_mode: "none",
          scopes: [],
          service: "google_calendar",
        },
        {
          composio_connected: false,
          direct_oauth_enabled: false,
          effective_auth_mode: "none",
          scopes: [],
          service: "googledrive",
        },
      ],
      status: "not_configured",
      storage_available: true,
      tenant_id: runtime.seed.tenant.id,
      token_healthy: false,
    };

    let receivedPutBody: Record<string, unknown> | undefined;
    let deleted = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/connectors/google-direct",
        () => currentState,
      )
      .on(
        "PUT",
        "/v0/tenants/{tenantId}/connectors/google-direct",
        ({ body }) => {
          receivedPutBody = body as Record<string, unknown>;
          const scopes =
            (receivedPutBody.scopes as GoogleDirectConfig["scopes"]) ?? [];
          currentState = {
            ...currentState,
            account_email: "owner@selfhosted.test",
            auth_mode: "direct_oauth",
            client_id:
              typeof receivedPutBody.client_id === "string"
                ? receivedPutBody.client_id
                : "",
            client_secret_configured: true,
            configured: true,
            connected: true,
            scopes,
            services: [
              {
                composio_connected: true,
                direct_oauth_enabled: scopes.some((s) =>
                  s.startsWith("gmail."),
                ),
                effective_auth_mode: "direct_oauth",
                scopes: scopes.filter((s) => s.startsWith("gmail.")),
                service: "gmail",
              },
              {
                composio_connected: false,
                direct_oauth_enabled: scopes.some((s) =>
                  s.startsWith("calendar."),
                ),
                effective_auth_mode: scopes.some((s) =>
                  s.startsWith("calendar."),
                )
                  ? "direct_oauth"
                  : "none",
                scopes: scopes.filter((s) => s.startsWith("calendar.")),
                service: "google_calendar",
              },
              {
                composio_connected: false,
                direct_oauth_enabled: scopes.some((s) =>
                  s.startsWith("drive."),
                ),
                effective_auth_mode: scopes.some((s) => s.startsWith("drive."))
                  ? "direct_oauth"
                  : "none",
                scopes: scopes.filter((s) => s.startsWith("drive.")),
                service: "googledrive",
              },
            ],
            status: "connected",
            token_expires_at: "2026-12-05T12:00:00Z",
            token_healthy: true,
          };
          return currentState;
        },
      )
      .on("DELETE", "/v0/tenants/{tenantId}/connectors/google-direct", () => {
        deleted = true;
        currentState = {
          ...currentState,
          account_email: undefined,
          client_id: undefined,
          client_secret_configured: false,
          configured: false,
          connected: false,
          scopes: [],
          status: "not_configured",
          token_expires_at: undefined,
          token_healthy: false,
        };
        return new Response(null, { status: 204 });
      });

    renderSection(runtime);

    expect(
      await screen.findByText(
        "Direct Google OAuth (Self-Hosted / No Composio)",
      ),
    ).toBeVisible();
    // Composio Gmail coexistence appears once config loads.
    expect(await screen.findByText("Composio")).toBeVisible();
    // 4-tier guardrails notice is always shown.
    expect(screen.getByText(/SHA-256 draft locking/i)).toBeVisible();

    // Open loopback setup guide and check redirect pattern + CLI command.
    fireEvent.click(screen.getByRole("button", { name: "Start local OAuth" }));
    expect(
      screen.getByText("http://127.0.0.1:<port>/oauth2/callback"),
    ).toBeVisible();
    expect(screen.getByText(/linger-computer google connect/)).toBeVisible();

    // Expand credentials form and enter BYO Client ID + write-only masked secret.
    fireEvent.click(
      screen.getByRole("button", { name: "Configure Direct OAuth" }),
    );
    const clientIdInput = screen.getByLabelText("Google Cloud OAuth Client ID");
    const secretInput = screen.getByLabelText(
      "OAuth Client Secret (write-only)",
    );
    expect(secretInput).toHaveAttribute("type", "password");

    fireEvent.change(clientIdInput, {
      target: { value: "444555666777-selfhost.apps.googleusercontent.com" },
    });
    fireEvent.change(secretInput, {
      target: { value: syntheticSecret },
    });

    // Enable gmail.compose scope as well.
    fireEvent.click(screen.getByLabelText(/gmail\.compose/i));

    fireEvent.click(screen.getByRole("button", { name: "Save credentials" }));

    await waitFor(() =>
      expect(
        screen.getByText("Direct Google OAuth configuration saved."),
      ).toBeVisible(),
    );

    expect(receivedPutBody).toMatchObject({
      client_id: "444555666777-selfhost.apps.googleusercontent.com",
      client_secret: syntheticSecret,
    });
    expect(receivedPutBody?.scopes).toContain("gmail.compose");

    // Plaintext secret MUST be cleared from the input and never echoed in DOM.
    expect(secretInput).toHaveValue("");
    expect(document.body.textContent).not.toContain(syntheticSecret);

    // Live token health & coexistence badges update cleanly.
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("Token healthy")).toBeVisible();
    expect(screen.getByText("Account: owner@selfhosted.test")).toBeVisible();
    expect(
      screen.getByText("Both active (Local Direct OAuth preferred)"),
    ).toBeVisible();

    // Disconnect requires confirmation before revoking credentials.
    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Direct OAuth" }),
    );
    expect(deleted).toBe(false);
    const cancelDialog = screen.getByRole("dialog", {
      name: "Disconnect Direct Google OAuth?",
    });
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(deleted).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Direct OAuth" }),
    );
    const confirmDialog = screen.getByRole("dialog", {
      name: "Disconnect Direct Google OAuth?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Disconnect Direct OAuth",
      }),
    );
    await waitFor(() => expect(deleted).toBe(true));
    expect(
      await screen.findByText(/Existing Composio connections remain untouched/),
    ).toBeVisible();
  });

  it("surfaces expired token health and validates required Client ID before saving", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => ({
        account_email: "expired@selfhosted.test",
        auth_mode: "direct_oauth" as const,
        available_scopes: AVAILABLE_SCOPES,
        client_id: "999888777-expired.apps.googleusercontent.com",
        client_secret_configured: true,
        configured: true,
        connected: false,
        guardrails: {
          always_allow_permitted: false,
          calendar_mutation_tier: "confirm_strict" as const,
          draft_sha256_lock_required: true,
          drive_share_tier: "confirm_strict" as const,
          send_email_tier: "confirm_strict" as const,
        },
        loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
        scopes: ["gmail.readonly" as const],
        services: [
          {
            composio_connected: false,
            direct_oauth_enabled: false,
            effective_auth_mode: "none" as const,
            scopes: ["gmail.readonly" as const],
            service: "gmail" as const,
          },
          {
            composio_connected: false,
            direct_oauth_enabled: false,
            effective_auth_mode: "none" as const,
            scopes: [],
            service: "google_calendar" as const,
          },
          {
            composio_connected: false,
            direct_oauth_enabled: false,
            effective_auth_mode: "none" as const,
            scopes: [],
            service: "googledrive" as const,
          },
        ],
        status: "expired" as const,
        storage_available: false,
        tenant_id: runtime.seed.tenant.id,
        token_expires_at: "2026-12-01T00:00:00Z",
        token_healthy: false,
      }),
    );

    renderSection(runtime);

    expect(await screen.findByText("Token expired")).toBeVisible();
    expect(screen.getByText(/TEAMHUB_SECRET_ENCRYPTION_KEY/)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Configure Direct OAuth" }),
    );
    const clientIdInput = screen.getByLabelText("Google Cloud OAuth Client ID");
    fireEvent.change(clientIdInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save credentials" }));

    expect(
      await screen.findByText("Enter a Google Cloud OAuth Client ID."),
    ).toBeVisible();
    expect(clientIdInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("1 scope selected")).toBeVisible();

    const guideBtn = screen.getByRole("button", { name: "Start local OAuth" });
    expect(guideBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(guideBtn);
    expect(guideBtn).toHaveAttribute("aria-expanded", "true");
  });

  it("wraps header actions cleanly on narrow mobile viewports and matches localized zh-CN search queries", async () => {
    const runtime = createTestTeamHubRuntime();
    renderSection(runtime);

    const heading = await screen.findByRole("heading", {
      name: "Direct Google OAuth (Self-Hosted / No Composio)",
    });
    const textContainer = heading.closest("div.min-w-0");
    expect(textContainer?.className).toContain("basis-60");
    const buttonGroup = screen
      .getByRole("button", { name: "Start local OAuth" })
      .closest("div");
    expect(buttonGroup?.className).not.toContain("shrink-0");

    await setLanguage("zh-CN");
    expect(matchesGoogleDirectQuery("\u76f4\u8fde")).toBe(true);
    expect(matchesGoogleDirectQuery("\u8c37\u6b4c")).toBe(true);
    expect(matchesGoogleDirectQuery("\u4e91\u76d8")).toBe(true);
    expect(matchesGoogleDirectQuery("direct")).toBe(true);
    expect(matchesGoogleDirectQuery("definitely-not-google")).toBe(false);
  });

  it("falls back safely for unknown Google service enums, localizes future token expiry in zh-CN, and avoids internal privatefs jargon", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const futureExpiry = new Date(
      Date.now() + 7 * 3_600_000 + 60_000,
    ).toISOString();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => ({
        account_email: "owner@example.com",
        auth_mode: "direct_oauth" as const,
        client_id: "123.apps.googleusercontent.com",
        client_secret_configured: true,
        configured: true,
        connected: true,
        guardrails: {
          calendar_mutation_tier: "confirm_strict" as const,
          drive_share_tier: "confirm_strict" as const,
          send_email_tier: "confirm_strict" as const,
        },
        loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
        scopes: ["gmail.readonly" as const],
        services: [
          {
            composio_connected: false,
            direct_oauth_enabled: true,
            effective_auth_mode: "direct_oauth" as const,
            scopes: [],
            service: "google_sheets" as never,
          },
        ],
        status: "connected" as const,
        storage_available: true,
        tenant_id: runtime.seed.tenant.id,
        token_expires_at: futureExpiry,
        token_healthy: true,
      }),
    );

    renderSection(runtime);

    expect(await screen.findByText("google_sheets")).toBeVisible();
    expect(screen.getByText(/7\u5c0f\u65f6\u540e/u)).toBeVisible();
    expect(screen.queryByText(/hours ago|just now/i)).toBeNull();
    expect(screen.queryByText(/privatefs/i)).toBeNull();
  });

  it("renders and expands safely when scopes, available_scopes, and services are null from Go", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      () => ({
        auth_mode: "direct_oauth",
        available_scopes: null,
        client_secret_configured: false,
        configured: false,
        connected: false,
        guardrails: {
          always_allow_permitted: false,
          calendar_mutation_tier: "confirm_strict",
          draft_sha256_lock_required: true,
          drive_share_tier: "confirm_strict",
          send_email_tier: "confirm_strict",
        },
        loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
        scopes: null,
        services: null,
        status: "not_configured",
        storage_available: true,
        tenant_id: runtime.seed.tenant.id,
        token_healthy: false,
      }),
    );

    renderSection(runtime);

    expect(
      await screen.findByRole("heading", {
        name: "Direct Google OAuth (Self-Hosted / No Composio)",
      }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Configure Direct OAuth" }),
    );
    expect(screen.getByText("3 scopes selected")).toBeVisible();
  });

  it("handles null tenant items when resolving fallback tenantId", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants", () => ({ items: null }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/apps"]}>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <GoogleDirectOAuthSection />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("blocks same-tick double submits on Save Google Direct configuration (#1411)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveSave!: (value: unknown) => void;
    const putSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/connectors/google-direct",
      putSpy,
    );

    renderSection(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Configure Direct OAuth" }),
    );
    const clientIdInput = screen.getByLabelText("Google Cloud OAuth Client ID");
    fireEvent.change(clientIdInput, {
      target: { value: "123456.apps.googleusercontent.com" },
    });

    const saveBtn = screen.getByRole("button", { name: "Save credentials" });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    resolveSave({
      auth_mode: "direct_oauth",
      available_scopes: [],
      client_id: "123456.apps.googleusercontent.com",
      client_secret_configured: false,
      configured: true,
      connected: false,
      guardrails: {
        always_allow_permitted: false,
        calendar_mutation_tier: "confirm_strict",
        draft_sha256_lock_required: true,
        drive_share_tier: "confirm_strict",
        send_email_tier: "confirm_strict",
      },
      loopback_redirect_pattern: "http://127.0.0.1:<port>/oauth2/callback",
      scopes: ["gmail.readonly"],
      services: [],
      status: "configured",
      storage_available: true,
      tenant_id: runtime.seed.tenant.id,
      token_healthy: false,
    });
  });
});
