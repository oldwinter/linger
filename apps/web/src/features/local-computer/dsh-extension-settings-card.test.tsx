import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ComputerDetail } from "./computer-detail";
import { DshExtensionSettingsCard } from "./dsh-extension-settings-card";

function render(ui: ReactElement, runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderUi(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
}

afterEach(cleanup);

describe("DshExtensionSettingsCard", () => {
  it("renders isolated default state and persists toggle changes via PUT dsh-settings", async () => {
    let allowHostPlugins = false;
    const putSpy = vi.fn();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => ({
        allow_host_plugins: allowHostPlugins,
        computer_id: "comp-dsh-1",
        online: true,
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      ({ body }) => {
        putSpy(body);
        allowHostPlugins = Boolean(
          typeof body === "object" &&
          body !== null &&
          "allow_host_plugins" in body &&
          body.allow_host_plugins,
        );
        return {
          allow_host_plugins: allowHostPlugins,
          computer_id: "comp-dsh-1",
          online: true,
          updated_at: "2026-12-22T02:00:00.000Z",
        };
      },
    );

    render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-1"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(screen.getByText("Isolated (default)")).toBeInTheDocument();
    });
    expect(toggle).not.toBeChecked();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(putSpy).toHaveBeenCalledWith({ allow_host_plugins: true });
      expect(toggle).toBeChecked();
      expect(screen.getByText("Reusing local extensions")).toBeInTheDocument();
    });
  });

  it("rolls back optimistic toggle and surfaces readable error when PUT fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => ({
        allow_host_plugins: false,
        computer_id: "comp-dsh-err",
        online: true,
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED"),
    );

    render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-err"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    await waitFor(() => {
      expect(toggle).toBeEnabled();
    });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).not.toBeChecked();
      expect(
        screen.getByText(
          "Could not save DeepSeek Harness extension settings. Please try again.",
        ),
      ).toBeInTheDocument();
    });
  });

  it("shows inside ComputerDetail when DeepSeek Harness is installed and hides when not installed", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => ({
        allow_host_plugins: false,
        computer_id: "comp-dsh-on",
        online: true,
      }),
    );

    const computerInstalled = {
      active_operations: 0,
      computer_id: "comp-dsh-on",
      daemon_version: "0.86.0",
      display_name: "Workstation",
      platform: "darwin" as const,
      runtimes: [
        {
          models: [],
          status: "ready" as const,
          type: "dsh" as const,
          version: "0.3.0-rc.4",
        },
      ],
      status: "online" as const,
      upgrade_required: false,
      workspace_grants: [],
    };

    const { unmount } = render(
      <ComputerDetail
        agents={[]}
        computer={computerInstalled}
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    expect(
      await screen.findByRole("switch", {
        name: "Allow reusing local DeepSeek extensions",
      }),
    ).toBeInTheDocument();
    unmount();

    const computerNotInstalled = {
      ...computerInstalled,
      runtimes: [
        { models: [], status: "not_installed" as const, type: "dsh" as const },
      ],
    };
    render(
      <ComputerDetail
        agents={[]}
        computer={computerNotInstalled}
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );
    expect(
      screen.queryByRole("switch", {
        name: "Allow reusing local DeepSeek extensions",
      }),
    ).not.toBeInTheDocument();
  });

  it("never misreports isolated when GET fails, disables switch, and recovers on retry", async () => {
    let failGet = true;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => {
        if (failGet) {
          return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
        }
        return {
          allow_host_plugins: true,
          computer_id: "comp-dsh-fail",
          online: true,
        };
      },
    );

    render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-fail"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    await waitFor(() => {
      expect(screen.getByText("Read failed")).toBeInTheDocument();
    });
    expect(screen.queryByText("Isolated (default)")).not.toBeInTheDocument();
    const toggle = screen.getByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    expect(toggle).toBeDisabled();

    failGet = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(toggle).toBeChecked();
      expect(screen.getByText("Reusing local extensions")).toBeInTheDocument();
    });
  });

  it("shows offline status without claiming isolated and auto-fetches when computer reconnects", async () => {
    const runtime = createTestTeamHubRuntime();
    const getSpy = vi.fn(() => ({
      allow_host_plugins: true,
      computer_id: "comp-dsh-reconn",
      online: true,
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      getSpy,
    );

    const { rerender } = render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-reconn"
        online={false}
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    expect(screen.getByText("Offline")).toBeInTheDocument();
    expect(screen.queryByText("Isolated (default)")).not.toBeInTheDocument();
    const toggle = screen.getByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    expect(toggle).toBeDisabled();
    expect(getSpy).not.toHaveBeenCalled();

    rerender(
      <DshExtensionSettingsCard
        computerId="comp-dsh-reconn"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(toggle).toBeEnabled();
      expect(toggle).toBeChecked();
      expect(screen.getByText("Reusing local extensions")).toBeInTheDocument();
    });
  });

  it("disables switch and shows error instead of stale cached boolean when reconnect read fails", async () => {
    let failGet = false;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => {
        if (failGet) {
          return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
        }
        return {
          allow_host_plugins: true,
          computer_id: "comp-dsh-reconn-fail",
          online: true,
        };
      },
    );

    const { rerender } = render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-reconn-fail"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(toggle).toBeChecked();
    });

    // Computer goes offline, then reconnects while the fresh read fails.
    failGet = true;
    rerender(
      <DshExtensionSettingsCard
        computerId="comp-dsh-reconn-fail"
        online={false}
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );
    expect(screen.getByText("Offline")).toBeInTheDocument();
    expect(toggle).toBeDisabled();

    rerender(
      <DshExtensionSettingsCard
        computerId="comp-dsh-reconn-fail"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Read failed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    });
    expect(toggle).toBeDisabled();
    expect(
      screen.queryByText("Reusing local extensions"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Isolated (default)")).not.toBeInTheDocument();
  });

  it("ignores stale-generation PUT rollback so it cannot clear a newer connection GET failure or re-enable the switch", async () => {
    let failGet = false;
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      () => {
        if (failGet) {
          return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
        }
        return {
          allow_host_plugins: false,
          computer_id: "comp-dsh-stale-put",
          online: true,
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      async () => {
        await putGate;
        return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
      },
    );

    const { rerender } = render(
      <DshExtensionSettingsCard
        computerId="comp-dsh-stale-put"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(screen.getByText("Isolated (default)")).toBeInTheDocument();
    });

    // Generation 1: trigger PUT that stays in flight across disconnect/reconnect.
    fireEvent.click(toggle);

    // Disconnect and reconnect into Generation 2 where the fresh GET fails.
    failGet = true;
    rerender(
      <DshExtensionSettingsCard
        computerId="comp-dsh-stale-put"
        online={false}
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );
    rerender(
      <DshExtensionSettingsCard
        computerId="comp-dsh-stale-put"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Read failed")).toBeInTheDocument();
    });
    expect(toggle).toBeDisabled();

    // Now the stale Generation 1 PUT fails: its rollback MUST be discarded so
    // Generation 2 stays on Read failed with the switch disabled.
    releasePut();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.getByText("Read failed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(toggle).toBeDisabled();
    expect(screen.queryByText("Isolated (default)")).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        "Could not save DeepSeek Harness extension settings. Please try again.",
      ),
    ).not.toBeInTheDocument();
  });

  it("allocates a fresh monotonic generation across A -> B -> A remounts so an unmounted PUT rollback cannot clear a remounted GET failure", async () => {
    let failGetA = false;
    let releasePutA!: () => void;
    const putAGate = new Promise<void>((resolve) => {
      releasePutA = resolve;
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      ({ params }) => {
        if (params.computerId === "comp-a" && failGetA) {
          return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
        }
        return {
          allow_host_plugins: false,
          computer_id: params.computerId,
          online: true,
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-settings",
      async () => {
        await putAGate;
        return teamHubErrorResponse(502, "DAEMON_REQUEST_FAILED");
      },
    );

    // Simulate ComputersPage switching key={computer_id}: A -> B -> A.
    const { rerender } = render(
      <DshExtensionSettingsCard
        computerId="comp-a"
        key="comp-a"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
      runtime,
    );

    const toggleA1 = await screen.findByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    await waitFor(() => {
      expect(toggleA1).toBeEnabled();
      expect(screen.getByText("Isolated (default)")).toBeInTheDocument();
    });

    // Mount 1 of A starts an in-flight PUT, then user switches to Computer B (unmounting A).
    fireEvent.click(toggleA1);
    rerender(
      <DshExtensionSettingsCard
        computerId="comp-b"
        key="comp-b"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Isolated (default)")).toBeInTheDocument();
    });

    // User switches back to Computer A (remounting a fresh instance) while GET fails.
    failGetA = true;
    rerender(
      <DshExtensionSettingsCard
        computerId="comp-a"
        key="comp-a"
        online
        teamHubApi={runtime.client.api}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Read failed")).toBeInTheDocument();
    });
    const toggleA2 = screen.getByRole("switch", {
      name: "Allow reusing local DeepSeek extensions",
    });
    expect(toggleA2).toBeDisabled();

    // Unmounted Mount 1 PUT now rejects: its rollback MUST NOT collide with Mount 2's
    // query key or re-enable the switch / clear the Read failed error state.
    releasePutA();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(screen.getByText("Read failed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(toggleA2).toBeDisabled();
    expect(screen.queryByText("Isolated (default)")).not.toBeInTheDocument();
  });
});
