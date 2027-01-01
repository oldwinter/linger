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

import { AppManageDialog } from "@/features/apps/app-manage-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import { WikiProfilePage } from "@/features/wiki/wiki-profile-page";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { DisconnectAccountDialog } from "./account-disconnect-dialogs";
import { AccountSettingsPage } from "./account-settings-page";
import { ChangeAccountDialog } from "./change-account-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ENOENT_DETAIL = "ENOENT: open /var/run/secret.sock";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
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

describe("Settings, Wiki, and Apps resilience (error sanitization and null crash guards)", () => {
  it("redacts ENOENT on DisconnectAccountDialog while preserving legitimate domain errors", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempt = 0;
    runtime.server.on(
      "POST",
      "/v0/external-connections/{externalConnectionId}/disconnects",
      () => {
        attempt += 1;
        if (attempt === 1) {
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            ENOENT_DETAIL,
          );
        }
        return teamHubErrorResponse(
          409,
          "CONFLICT",
          "Connection revision is out of date.",
        );
      },
    );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <DisconnectAccountDialog
          client={runtime.client}
          connection={makeConnection()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const btn = screen.getByRole("button", { name: "Disconnect" });
    fireEvent.click(btn);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Account could not be disconnected.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connection revision is out of date.",
    );
  });

  it("redacts ENOENT on WikiProfilePage editor save and guards 200 OK null account-profile", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/personal-profile", () => ({
        building_since: null,
        current: {
          created_at: "2026-12-15T00:00:00Z",
          id: "prof-rev-12",
          markdown: "# Avery\n\n## Background\n\nOverview text",
          profile: {
            background: { overview: "Overview text", points: [], timeline: [] },
            communication_style: { overview: "", points: [] },
            preferences: { overview: "", points: [] },
            working_style: { overview: "", points: [] },
            writing_style: { overview: "", points: [] },
          },
          source: "human",
        },
        sources: { selected_room_ids: [] },
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/account-profile",
        () =>
          new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          }),
      )
      .on("POST", "/v0/tenants/{tenantId}/personal-profile/revisions", () =>
        teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
      );

    render(
      <MemoryRouter
        initialEntries={[`/t/${runtime.seed.tenant.id}/library/wiki?edit=1`]}
      >
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<WikiProfilePage />}
                path="/t/:tenantId/library/wiki"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const textbox = await screen.findByRole("textbox", {
      name: "Profile Markdown",
    });
    fireEvent.change(textbox, {
      target: { value: "# Avery\n\n## Background\n\nUpdated text" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong on the server.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("redacts ENOENT on AppManageDialog status check", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/external-connections/{externalConnectionId}/status-checks",
      () => teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog
            app={makeApp()}
            connections={[makeConnection()]}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Check alice@example\.com/i }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Connection action failed.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("renders AccountSettingsPage + AccountProfileHero cleanly on 200 OK null account-profile and redacts PATCH/GET ENOENT", async () => {
    const runtime = createTestTeamHubRuntime();
    let getMode: "null" | "enoent" | "valid" = "null";
    runtime.server.on("GET", "/v0/tenants/{tenantId}/account-profile", () => {
      if (getMode === "null") {
        return new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      }
      if (getMode === "enoent") {
        return teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL);
      }
      return {
        avatar_image: "",
        background_image: "",
        bio: "",
        bio_user_managed: false,
        email: "jenny@example.com",
        name: "Jenny",
        name_user_managed: true,
        organization: "Northstar",
        organization_user_managed: false,
      };
    });
    runtime.server.on("PATCH", "/v0/tenants/{tenantId}/account-profile", () =>
      teamHubErrorResponse(500, "STORAGE_UNAVAILABLE", ENOENT_DETAIL),
    );

    // 1. 200 OK null account-profile -> renders without crashing.
    render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/settings/general"]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<AccountSettingsPage />}
                path="/t/:tenantId/settings/general"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("account-profile-hero")).toBeVisible();
    cleanup();

    // 2. GET account-profile 500 ENOENT -> redacted localized alert.
    getMode = "enoent";
    render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/settings/general"]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<AccountSettingsPage />}
                path="/t/:tenantId/settings/general"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const getAlert = await screen.findByRole("alert");
    expect(getAlert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(getAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    cleanup();

    // 3. PATCH account-profile 500 ENOENT -> redacted localized alert.
    getMode = "valid";
    render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/settings/general"]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<AccountSettingsPage />}
                path="/t/:tenantId/settings/general"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    fireEvent.click(
      await screen.findByTestId("account-profile-edit-name-button"),
    );
    const input = await screen.findByRole("textbox", { name: "Display name" });
    fireEvent.change(input, { target: { value: "Jenny Updated" } });
    fireEvent.blur(input);
    const patchAlert = await screen.findByRole("alert");
    expect(patchAlert).toHaveTextContent("Something went wrong on the server.");
    expect(patchAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });

  it("redacts ENOENT on ChangeAccountDialog and ChangePasswordDialog while preserving legitimate domain errors", async () => {
    const changeEmail = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "STORAGE_UNAVAILABLE",
          message: ENOENT_DETAIL,
          status: 500,
        }),
      )
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "EMAIL_REJECTED",
          message: "Email already in use",
          status: 409,
        }),
      );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <ChangeAccountDialog
          changeEmail={changeEmail}
          currentEmail="old@example.com"
          isDefaultEmail={false}
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const emailDialog = screen.getByRole("dialog", {
      name: "Change sign-in account",
    });
    fireEvent.change(within(emailDialog).getByLabelText("New sign-in email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(within(emailDialog).getByLabelText("Current password"), {
      target: { value: "secret-pass" },
    });
    const saveEmailBtn = within(emailDialog).getByRole("button", {
      name: "Save account",
    });
    fireEvent.click(saveEmailBtn);
    const emailAlert = await within(emailDialog).findByRole("alert");
    expect(emailAlert).toHaveTextContent("Something went wrong on the server.");
    expect(emailAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    await waitFor(() => expect(saveEmailBtn).toBeEnabled());
    fireEvent.click(saveEmailBtn);
    expect(await within(emailDialog).findByRole("alert")).toHaveTextContent(
      "Email already in use",
    );
    cleanup();

    const changePassword = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "STORAGE_UNAVAILABLE",
          message: ENOENT_DETAIL,
          status: 500,
        }),
      )
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "INVALID_CURRENT_PASSWORD",
          message: "Invalid current password",
          status: 400,
        }),
      );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <ChangePasswordDialog
          changePassword={changePassword}
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const pwDialog = screen.getByRole("dialog", { name: "Change password" });
    for (const [label, value] of [
      ["Current password", "old-pass"],
      ["New password", "new-pass-123"],
      ["Confirm new password", "new-pass-123"],
    ] as const) {
      fireEvent.change(within(pwDialog).getByLabelText(label), {
        target: { value },
      });
    }
    const savePwBtn = within(pwDialog).getByRole("button", {
      name: "Change password",
    });
    fireEvent.click(savePwBtn);
    const pwAlert = await within(pwDialog).findByRole("alert");
    expect(pwAlert).toHaveTextContent("Something went wrong on the server.");
    expect(pwAlert.textContent).not.toMatch(/ENOENT|secret\.sock/i);

    await waitFor(() => expect(savePwBtn).toBeEnabled());
    fireEvent.click(savePwBtn);
    expect(await within(pwDialog).findByRole("alert")).toHaveTextContent(
      "Invalid current password",
    );
  });
});
