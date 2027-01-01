import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ComputeMeshSection } from "./compute-mesh-section";

function renderSection(
  computerId: string,
  runtime = createTestTeamHubRuntime(),
  online = true,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ComputeMeshSection
        computerId={computerId}
        online={online}
        teamHubApi={runtime.client.api}
      />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("ComputeMeshSection", () => {
  it("uses the peer ID for an invalid name and keeps only displayable telemetry", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/local-computers/{computerId}/compute-mesh",
      () => ({
        peers: [
          null,
          42,
          { id: {} },
          {
            id: "peer1",
            display_name: {},
            transport: {},
            loaded_models: [{}, null, "Demo Model"],
          },
        ],
        game_mode: { enabled: false, state: "disabled", active_action: "none" },
      }),
    );
    renderSection("comp-1", runtime);
    expect(await screen.findByText("peer1")).toBeVisible();
    expect(screen.getByText("Demo Model")).toBeVisible();
    expect(document.body).not.toHaveTextContent("[object Object]");
  });

  it("loads live mesh peers, displays game mode yield details, and toggles game mode via PUT", async () => {
    const runtime = createTestTeamHubRuntime();
    const putGameMode = vi.fn(({ body }: { body: unknown }) => {
      const enabled = Boolean((body as { enabled?: unknown })?.enabled);
      return {
        enabled,
        state: enabled ? "normal" : "disabled",
        active_action: "none",
      };
    });

    runtime.server
      .on("GET", "/v0/local-computers/{computerId}/compute-mesh", () => ({
        computer_id: "comp-1",
        peers: [
          {
            id: "peer-local",
            display_name: "Mac Studio",
            endpoint_url: "http://127.0.0.1:8000",
            transport: "loopback",
            healthy: true,
            latency_ms: 4,
            free_vram_gb: 14.5,
            total_vram_gb: 24,
            active_slots: 1,
            max_slots: 2,
            thermal_throttled: false,
            loaded_models: ["qwen3-8b-q4"],
            is_local: true,
          },
          {
            id: "peer-remote",
            display_name: "Workstation RTX",
            endpoint_url: "http://100.64.0.2:8000",
            transport: "tailscale",
            healthy: true,
            latency_ms: 18,
            free_vram_gb: 22,
            total_vram_gb: 24,
            active_slots: 0,
            max_slots: 4,
            thermal_throttled: true,
            loaded_models: ["qwen3-14b-q4"],
            is_local: false,
          },
        ],
        game_mode: {
          enabled: true,
          state: "yielding",
          active_action: "rerouted_to_peer",
          trigger_process: "Cyberpunk2077",
          rerouted_peer_id: "peer-remote",
          cooldown_remaining_s: 45,
          gpu_utilization_pct: 92,
        },
        failover_target_id: "peer-remote",
        is_local_fallback: false,
        online: true,
        supported: true,
      }))
      .on(
        "PUT",
        "/v0/local-computers/{computerId}/compute-mesh/game-mode",
        putGameMode,
      );

    renderSection("comp-1", runtime, true);

    expect(await screen.findByText("Mac Studio")).toBeVisible();
    expect(screen.getByText("Workstation RTX")).toBeVisible();
    expect(screen.getByText("Mesh live")).toBeVisible();
    expect(screen.getByText("Yielding GPU")).toBeVisible();
    expect(screen.getByText("Rerouted to peer")).toBeVisible();
    expect(
      screen.getByText("Detected foreground app: Cyberpunk2077"),
    ).toBeVisible();
    expect(screen.getByText("Rerouted peer: Workstation RTX")).toBeVisible();
    expect(screen.getByText("Cooldown remaining: 45s")).toBeVisible();
    expect(screen.getByText("Failover target")).toBeVisible();
    expect(screen.getByText("Thermal throttled")).toBeVisible();
    expect(screen.getByText("qwen3-8b-q4")).toBeVisible();

    // Aggregate Mesh VRAM stacked allocation bar across 2 online peers:
    // total = 48 GB, free = 14.5 + 22 = 36.5 GB -> used = 11.5 GB.
    expect(screen.getByText("Aggregate Mesh VRAM")).toBeVisible();
    expect(
      screen.getByText("37 GB free · 12 / 48 GB used (2 online)"),
    ).toBeVisible();
    expect(screen.getByText("Mac Studio (used)")).toBeVisible();
    expect(screen.getByText("Workstation RTX (used)")).toBeVisible();
    expect(screen.getByText("Free Mesh VRAM")).toBeVisible();

    const toggle = screen.getByRole("switch", {
      name: "Toggle Game Mode Auto-Yield",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(putGameMode).toHaveBeenCalledTimes(1);
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });
    expect(screen.getByText("Off")).toBeVisible();
  });

  it("shows error with Retry on load failure and renders Chinese copy when zh-CN is active", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    let failed = true;
    runtime.server.on(
      "GET",
      "/v0/local-computers/{computerId}/compute-mesh",
      () => {
        if (failed) {
          return teamHubErrorResponse(503, "UNAVAILABLE", "Mesh unavailable");
        }
        return {
          computer_id: "comp-zh",
          peers: [],
          game_mode: {
            enabled: true,
            state: "normal",
            active_action: "none",
          },
          is_local_fallback: true,
          online: false,
          supported: true,
        };
      },
    );

    renderSection("comp-zh", runtime, false);

    expect(await screen.findByText(zhCN.computeMesh.loadError)).toBeVisible();
    expect(screen.queryByText("Mesh unavailable")).toBeNull();
    failed = false;
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.computeMesh.retry }),
    );
    expect(
      await screen.findByText(zhCN.computeMesh.statusOffline),
    ).toBeVisible();
    expect(screen.getByText(zhCN.computeMesh.gameModeTitle)).toBeVisible();
    expect(screen.getByText(zhCN.computeMesh.peersEmpty)).toBeVisible();
  });

  it("maps real Daemon YieldActionKind enums to localized labels instead of raw snake_case", async () => {
    for (const [action, expected] of [
      ["pause_background_models", "Background jobs paused"],
      ["migrate_to_peer", "Rerouted to peer"],
      ["resume_after_cooldown", "Resumed after cooldown"],
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/local-computers/{computerId}/compute-mesh",
        () => ({
          computer_id: `comp-${action}`,
          peers: [],
          game_mode: {
            enabled: true,
            state: "yielding",
            active_action: action,
            trigger_process: "EldenRing",
          },
          is_local_fallback: true,
          online: true,
          supported: true,
        }),
      );

      const { unmount } = renderSection(`comp-${action}`, runtime, true);
      expect(await screen.findByText(expected)).toBeVisible();
      expect(screen.queryByText(action)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("filters peers:[null], localizes unknown active_action, wraps trigger_process, and locks same-tick Game Mode double-clicks (#1374)", async () => {
    const runtime = createTestTeamHubRuntime();
    let putCalls = 0;
    const putGate: { resolve?: () => void } = {};
    runtime.server
      .on("GET", "/v0/local-computers/{computerId}/compute-mesh", () => ({
        computer_id: "comp-chaos",
        peers: [
          null as never,
          {
            active_slots: 1,
            display_name: "Studio Mac",
            free_vram_gb: 24,
            healthy: true,
            id: "peer-local",
            is_local: true,
            latency_ms: 1,
            max_slots: 4,
            thermal_throttled: false,
            total_vram_gb: 32,
          },
        ],
        game_mode: {
          active_action: "future_thermal_shed_v9" as never,
          enabled: false,
          state: "yielding",
          trigger_process:
            "VeryLongGameExecutableNameWithoutSpacesForMobileOverflowCheck.app",
        },
        is_local_fallback: false,
        online: true,
        supported: true,
      }))
      .on(
        "PUT",
        "/v0/local-computers/{computerId}/compute-mesh/game-mode",
        async () => {
          putCalls += 1;
          await new Promise<void>((resolve) => {
            putGate.resolve = resolve;
          });
          return {
            active_action: "none",
            enabled: true,
            state: "normal",
          };
        },
      );

    renderSection("comp-chaos", runtime, true);

    expect(await screen.findByText("Custom yield policy active")).toBeVisible();
    expect(screen.queryByText("future_thermal_shed_v9")).toBeNull();
    expect(screen.getByText("Studio Mac")).toBeVisible();

    const toggle = screen.getByRole("switch", {
      name: "Toggle Game Mode Auto-Yield",
    });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(putCalls).toBe(1));
    putGate.resolve?.();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(putCalls).toBe(1);
  });

  it("sanitizes raw host socket and ENOENT errors in both load and game-mode alerts", async () => {
    const runtime = createTestTeamHubRuntime();
    let failLoad = true;
    runtime.server
      .on("GET", "/v0/local-computers/{computerId}/compute-mesh", () => {
        if (failLoad) {
          return teamHubErrorResponse(
            502,
            "COMPUTE_MESH_UNAVAILABLE",
            "dial unix /var/run/linger-mesh.sock: connect: ENOENT",
          );
        }
        return {
          computer_id: "comp-sec",
          peers: [],
          game_mode: {
            enabled: false,
            state: "disabled",
            active_action: "none",
          },
          is_local_fallback: false,
          online: true,
          supported: true,
        };
      })
      .on(
        "PUT",
        "/v0/local-computers/{computerId}/compute-mesh/game-mode",
        () =>
          teamHubErrorResponse(
            502,
            "COMPUTE_MESH_UNAVAILABLE",
            "dial unix /var/run/linger-mesh.sock: connect: ENOENT",
          ),
      );

    renderSection("comp-sec", runtime, true);

    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert).toHaveTextContent("Could not load Compute Mesh status.");
    expect(loadAlert.textContent).not.toMatch(
      /\/var\/run|linger-mesh\.sock|ENOENT|dial unix/,
    );

    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const toggle = await screen.findByRole("switch", {
      name: "Toggle Game Mode Auto-Yield",
    });
    fireEvent.click(toggle);

    const updateAlert = await screen.findByRole("alert");
    expect(updateAlert).toHaveTextContent(
      "Could not update Game Mode setting.",
    );
    expect(updateAlert.textContent).not.toMatch(
      /\/var\/run|linger-mesh\.sock|ENOENT|dial unix/,
    );
  });
});
