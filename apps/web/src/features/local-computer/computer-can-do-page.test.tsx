import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComputerCanDoPage } from "./computer-can-do-page";
import type { ComputerPermissionStatus } from "./computer-permissions-api";

const permissionsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/permissions";

function status(
  screenState: ComputerPermissionStatus["subjects"][number]["permissions"][number]["state"],
): ComputerPermissionStatus {
  return {
    host: "desktop",
    platform: "darwin",
    subjects: [
      {
        permissions: [
          {
            id: "screen_recording",
            prompt: "available",
            relaunch_required: false,
            state: screenState,
          },
          {
            id: "accessibility",
            prompt: "available",
            relaunch_required: false,
            state: "granted",
          },
        ],
        subject: "linger",
      },
    ],
  };
}

function renderPage(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const router = createMemoryRouter(
    [
      {
        element: <ComputerCanDoPage />,
        path: "/t/:tenantId/settings/computers/:computerId/can-do",
      },
    ],
    {
      initialEntries: [
        "/t/tenant-northstar/settings/computers/computer-jenny-mac/can-do",
      ],
    },
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("What this Mac can do", () => {
  it("asks macOS for screen recording and shows the grant", async () => {
    const runtime = createTestTeamHubRuntime();
    const posted: unknown[] = [];
    let current = status("not_determined");
    runtime.server.on("GET", permissionsPath, () => current);
    runtime.server.on("POST", permissionsPath, ({ body }) => {
      posted.push(body);
      current = status("granted");
      return current;
    });
    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "What Jenny's Mac can do" }),
    ).toBeVisible();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Ask macOS for Screen Recording",
      }),
    );
    await waitFor(() => expect(screen.getAllByText("Granted")).toHaveLength(2));
    expect(
      screen.queryByRole("button", { name: "Ask macOS for Screen Recording" }),
    ).toBeNull();
    expect(posted).toEqual([
      {
        action: "prompt",
        permission: "screen_recording",
        subject: "linger",
      },
    ]);
  });

  it("says when the computer has no macOS permissions", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", permissionsPath, () => ({
      host: "standalone",
      platform: "linux",
      subjects: [],
    }));
    renderPage(runtime);
    expect(
      await screen.findByText(
        "This computer does not use macOS privacy permissions.",
      ),
    ).toBeVisible();
  });

  it("renders unknown macOS permission, subject, and state enums without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", permissionsPath, () => ({
      host: "desktop",
      platform: "darwin",
      subjects: [
        {
          permissions: [
            {
              id: "full_disk_access" as never,
              prompt: "settings_only",
              relaunch_required: false,
              state: "restricted" as never,
            },
          ],
          subject: "voice_helper" as never,
        },
      ],
    }));
    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "voice_helper" }),
    ).toBeVisible();
    expect(screen.getByText("full_disk_access")).toBeVisible();
    expect(screen.getByText("restricted")).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Open Settings for full_disk_access",
      }),
    ).toBeVisible();
  });

  it("opens System Settings when a permission is denied even if prompt is available", async () => {
    const runtime = createTestTeamHubRuntime();
    const posted: unknown[] = [];
    runtime.server.on("GET", permissionsPath, () => status("denied"));
    runtime.server.on("POST", permissionsPath, ({ body }) => {
      posted.push(body);
      return status("denied");
    });
    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Open Settings for Screen Recording",
      }),
    );
    await waitFor(() =>
      expect(posted).toEqual([
        {
          action: "open_settings",
          permission: "screen_recording",
          subject: "linger",
        },
      ]),
    );
  });

  it("shows signing health banner and extended permissions from local Desktop overview", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", permissionsPath, () => status("granted"));
    const acted: unknown[] = [];
    const previousDesktop = (window as { lingerDesktop?: unknown })
      .lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        enroll: async () => ({ computerId: "computer-jenny-mac" }),
        getStatus: async () => ({
          activeOperations: 0,
          bridge: "online",
          computerId: "computer-jenny-mac",
          runtime: "ready",
        }),
        onStatus: () => () => {},
      },
      permissions: {
        act: async (step: unknown) => {
          acted.push(step);
        },
        getOverview: async () => ({
          permissions: [
            {
              id: "screen_recording",
              prompt: "available",
              relaunch_required: false,
              state: "granted",
            },
            {
              id: "accessibility",
              prompt: "available",
              relaunch_required: false,
              state: "granted",
            },
            {
              id: "microphone",
              prompt: "available",
              relaunch_required: false,
              state: "granted",
            },
            {
              id: "automation",
              prompt: "available",
              relaunch_required: false,
              state: "not_determined",
            },
            {
              id: "folders",
              prompt: "available",
              relaunch_required: false,
              state: "granted",
            },
            {
              id: "full_disk",
              prompt: "settings_only",
              relaunch_required: false,
              state: "denied",
            },
            {
              id: "app_management",
              prompt: "settings_only",
              relaunch_required: false,
              state: "unknown",
            },
          ],
          signing: {
            mode: "adhoc",
            stableIdentity: false,
          },
        }),
      },
    };
    try {
      renderPage(runtime);
      expect(await screen.findByText(/Ad-hoc signed build/i)).toBeVisible();
      expect(screen.getByText("App Management")).toBeVisible();
      expect(screen.getByText("Full Disk Access")).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", {
          name: "Open Settings for App Management",
        }),
      );
      await waitFor(() =>
        expect(acted).toEqual([
          {
            action: "open_settings",
            permission: "app_management",
            subject: "linger",
          },
        ]),
      );
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = previousDesktop;
    }
  });

  it("renders cleanly when local-computers returns Go workspace_grants: null (#1437)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          {
            ...runtime.seed.localComputers[0]!,
            workspace_grants: null as never,
          },
        ],
      }))
      .on("GET", permissionsPath, () => status("granted"));

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "What Jenny's Mac can do" }),
    ).toBeVisible();
  });

  it("filters null entries in permissions subjects/entries and workspace_grants without miscounting (#1437)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          null as never,
          {
            ...runtime.seed.localComputers[0]!,
            runtimes: [null as never],
            workspace_grants: [null as never],
          },
        ],
      }))
      .on("GET", permissionsPath, () => ({
        host: "desktop",
        platform: "darwin",
        subjects: [
          null as never,
          {
            permissions: [
              null as never,
              {
                id: "screen_recording",
                prompt: "available",
                relaunch_required: false,
                state: "granted",
              },
            ],
            subject: "linger",
          },
        ],
      }));

    renderPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "What Jenny's Mac can do" }),
    ).toBeVisible();
    expect(await screen.findByText("Screen Recording")).toBeVisible();
    expect(screen.getByText("No folders granted yet")).toBeVisible();
    expect(screen.queryByText(/1 folder/i)).toBeNull();
    const computersPage =
      await runtime.client.listTenantLocalComputers("tenant-northstar");
    expect(computersPage.items[0]?.workspace_grants).toEqual([]);
  });

  it("synchronously locks same-frame double-clicks on permission actions and unlocks on settle", async () => {
    const runtime = createTestTeamHubRuntime();
    let postCalls = 0;
    let releaseFirst!: () => void;
    let current = status("not_determined");
    runtime.server.on("GET", permissionsPath, () => current);
    runtime.server.on("POST", permissionsPath, () => {
      postCalls += 1;
      if (postCalls === 1) {
        return new Promise<ComputerPermissionStatus>((resolve) => {
          releaseFirst = () => resolve(current);
        });
      }
      current = status("granted");
      return current;
    });

    renderPage(runtime);

    const requestBtn = await screen.findByRole("button", {
      name: "Ask macOS for Screen Recording",
    });
    fireEvent.click(requestBtn);
    fireEvent.click(requestBtn);
    await waitFor(() => expect(postCalls).toBe(1));

    releaseFirst();
    await waitFor(() => expect(requestBtn).toBeEnabled());

    // Unlocks cleanly so a subsequent click works.
    fireEvent.click(requestBtn);
    await waitFor(() => expect(postCalls).toBe(2));
    await waitFor(() => expect(screen.getAllByText("Granted")).toHaveLength(2));
  });
});
