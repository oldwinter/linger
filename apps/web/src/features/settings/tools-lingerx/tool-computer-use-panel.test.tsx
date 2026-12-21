// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ToolComputerUsePanel } from "./panels/tool-computer-use-panel";
import { ToolConnectorsPanel } from "./panels/tool-connectors-panel";

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

function renderComputerUse(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  options?: {
    readonly initialEntry?: string;
    readonly desktopComputerId?: string;
    readonly isDesktop?: boolean;
  },
) {
  if (options?.isDesktop) {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      version: "0.11.0",
      ...(options.desktopComputerId
        ? {
            computer: {
              getStatus: async () => ({
                bridge: "ready",
                runtime: "ready",
                computerId: options.desktopComputerId,
                activeOperations: 0,
              }),
              onStatus: () => () => {},
              enroll: async () => ({ computerId: options.desktopComputerId! }),
            },
          }
        : {}),
    };
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/computer-use",
        element: <ToolComputerUsePanel />,
      },
    ],
    {
      initialEntries: [
        options?.initialEntry ??
          "/t/tenant-northstar/settings/tools/computer-use",
      ],
    },
  );

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("ToolComputerUsePanel & ToolConnectorsPanel regressions (P2-11, P2-12)", () => {
  it("shows explicit error and retry when computer inventory fails instead of fake empty state (P2-11)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "Inventory down"),
    );

    renderComputerUse(runtime);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load connected computers.",
    );
    expect(screen.queryByText(/No Local Computers connected/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("shows explicit offline message for desktop apps on offline computers and preserves ComputerAppGrants error retry on online computers (P2-11)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-offline",
          display_name: "Offline Mac",
          hostname: "offline.local",
          platform: "darwin" as const,
          status: "offline" as const,
          last_seen_at: "2026-12-20T00:00:00Z",
        },
        {
          computer_id: "comp-online",
          display_name: "Online Mac",
          hostname: "online.local",
          platform: "darwin" as const,
          status: "online" as const,
          last_seen_at: "2026-12-21T00:00:00Z",
        },
      ],
    }));
    let appGrantsCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants",
      () => {
        appGrantsCalls += 1;
        return teamHubErrorResponse(500, "INTERNAL_ERROR", "Grants down");
      },
    );

    // Offline computer shows offline message, never fake empty state.
    renderComputerUse(runtime, {
      initialEntry:
        "/t/tenant-northstar/settings/tools/computer-use?computer=comp-offline",
    });
    expect(
      await screen.findByText(
        "This computer is offline. Bring it online to view or revoke allowed desktop apps.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "No desktop apps have persistent grants on this computer yet.",
      ),
    ).toBeNull();
    expect(appGrantsCalls).toBe(0);

    cleanup();

    // Online computer with failed app-grants mounts ComputerAppGrants error + Retry (not empty state)
    // and does not trigger a mount/refetch loop.
    renderComputerUse(runtime, {
      initialEntry:
        "/t/tenant-northstar/settings/tools/computer-use?computer=comp-online",
    });
    expect(
      await screen.findByText("Could not load allowed desktop apps."),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "No desktop apps have persistent grants on this computer yet.",
      ),
    ).toBeNull();
    expect(appGrantsCalls).toBe(1);
  });

  it("does not mount interactive PointChatSettingsCard when a remote computer is selected on Desktop (P2-12)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-local",
          display_name: "This MacBook",
          hostname: "local.local",
          platform: "darwin" as const,
          status: "online" as const,
          last_seen_at: "2026-12-21T00:00:00Z",
        },
        {
          computer_id: "comp-remote",
          display_name: "Studio Mac",
          hostname: "studio.local",
          platform: "darwin" as const,
          status: "online" as const,
          last_seen_at: "2026-12-21T00:00:00Z",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants",
      () => ({ items: [] }),
    );

    renderComputerUse(runtime, {
      desktopComputerId: "comp-local",
      initialEntry:
        "/t/tenant-northstar/settings/tools/computer-use?computer=comp-remote",
      isDesktop: true,
    });

    expect(
      await screen.findByTestId("tool-computer-use-point-chat-remote-note"),
    ).toBeVisible();
    const switchBtn = screen.getByTestId("tool-computer-use-switch-local-btn");
    fireEvent.click(switchBtn);

    // Switching back to the local computer removes the remote-only notice.
    await waitFor(() =>
      expect(
        screen.queryByTestId("tool-computer-use-point-chat-remote-note"),
      ).toBeNull(),
    );
  });

  it("never mounts interactive PointChatSettingsCard on Desktop when computer inventory fails or is unresolved for ?computer=comp-remote (P2-12)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "Inventory down"),
    );

    renderComputerUse(runtime, {
      desktopComputerId: "comp-local",
      initialEntry:
        "/t/tenant-northstar/settings/tools/computer-use?computer=comp-remote",
      isDesktop: true,
    });

    expect(
      await screen.findByTestId("tool-computer-use-point-chat-error-note"),
    ).toBeVisible();
    expect(screen.queryByText(/Point & Chat shortcut/i)).toBeNull();
    expect(screen.queryByRole("switch", { name: /Point & Chat/i })).toBeNull();
  });

  it("renders a single Inbound Webhooks heading in ToolConnectorsPanel (P2-12)", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/settings/tools/connectors",
          element: <ToolConnectorsPanel />,
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/tools/connectors"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("tool-panel-connectors");
    const webhookHeadings = await screen.findAllByRole("heading", {
      name: /Inbound Webhooks/i,
    });
    expect(webhookHeadings).toHaveLength(1);
  });
});
