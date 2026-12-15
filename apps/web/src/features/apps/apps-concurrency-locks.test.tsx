import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  AppManageDialog,
  DisconnectConnectionDialog,
} from "./app-manage-dialog";

afterEach(cleanup);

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

describe("AppManageDialog and DisconnectConnectionDialog concurrency locks (#1411)", () => {
  it("blocks same-tick double clicks on status check and auto-reminders toggle", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveCheck!: (value: unknown) => void;
    const statusCheckSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    let resolveReminders!: (value: unknown) => void;
    const remindersSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveReminders = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/external-connections/{externalConnectionId}/status-checks",
      statusCheckSpy,
    );
    runtime.server.on(
      "PUT",
      "/v0/external-connections/{externalConnectionId}/auto-reminders",
      remindersSpy,
    );

    const connection = makeConnection();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AppManageDialog
            app={makeApp()}
            connections={[connection]}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const checkBtn = screen.getByRole("button", {
      name: /Check alice@example\.com/i,
    });
    fireEvent.click(checkBtn);
    fireEvent.click(checkBtn);
    await waitFor(() => expect(statusCheckSpy).toHaveBeenCalledTimes(1));
    resolveCheck({ ...connection, revision: 4 });

    const remindersSwitch = screen.getByRole("switch", {
      name: /Auto reminders for alice@example\.com/i,
    });
    fireEvent.click(remindersSwitch);
    fireEvent.click(remindersSwitch);
    await waitFor(() => expect(remindersSpy).toHaveBeenCalledTimes(1));
    resolveReminders({ ...connection, auto_reminders: true, revision: 5 });
  });

  it("blocks same-tick double clicks on Disconnect so no self-conflict 409 banner appears", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveDisconnect!: (value: unknown) => void;
    const disconnectSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDisconnect = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/external-connections/{externalConnectionId}/disconnects",
      disconnectSpy,
    );

    const connection = makeConnection();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DisconnectConnectionDialog
            connection={connection}
            onClose={vi.fn()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const disconnectBtn = screen.getByRole("button", { name: "Disconnect" });
    fireEvent.click(disconnectBtn);
    fireEvent.click(disconnectBtn);
    await waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));
    resolveDisconnect({ ...connection, revision: 4, status: "disconnecting" });
  });
});
