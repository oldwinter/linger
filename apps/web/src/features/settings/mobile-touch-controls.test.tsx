import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ResourceHealthCapsule } from "@/features/resource-manager/resource-health-capsule";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceHealth,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "@/features/resource-manager/resource-manager-client";
import { ReplyTelemetryFooter } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-footer";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountProfileHero } from "./account-profile-hero";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeCriticalResourceClient(): WebDesktopResourcesApi {
  const health: ResourceHealth = {
    sampledAtMs: 1_765_000_000_000,
    daemonReachable: true,
    hostMemoryPressure: "critical",
    hostRamTotalBytes: 24 * GIB,
    hostRamAvailableBytes: 0.9 * GIB,
    hostRamUsedBytes: 23.1 * GIB,
    hostSwapUsedBytes: 9.2 * GIB,
    hostSwapTotalBytes: 12 * GIB,
    hostCompressedBytes: 2.1 * GIB,
    loadAvg: [3.2, 2.8, 2.1],
    activeOperationsCount: 1,
    parkedResidentsCount: 0,
    loadedModelsCount: 1,
    knownOrphanCount: 1,
    knownOrphanBytes: 420 * MIB,
    reclaimableEstimateBytes: 2.4 * GIB,
    backpressureActive: true,
    electronMemoryBytes: 320 * MIB,
    nativeServicesMemoryBytes: 240 * MIB,
    totalLingerXMemoryBytes: 3.1 * GIB,
  };
  const snapshot: ResourceSnapshot = {
    sampledAtMs: health.sampledAtMs,
    daemonReachable: true,
    host: {
      platform: "darwin",
      ramTotalBytes: health.hostRamTotalBytes,
      ramUsedBytes: health.hostRamUsedBytes,
      ramAvailableBytes: health.hostRamAvailableBytes,
      compressedBytes: health.hostCompressedBytes,
      swapUsedBytes: health.hostSwapUsedBytes,
      swapTotalBytes: health.hostSwapTotalBytes,
      memoryPressure: "critical",
      backpressureActive: true,
      loadAvg: health.loadAvg,
      cpuCores: 10,
    },
    summary: {
      totalLingerXMemoryBytes: health.totalLingerXMemoryBytes,
      activeTasksBytes: 1.2 * GIB,
      localModelsBytes: 1.1 * GIB,
      parkedResidentsBytes: 0,
      coreEngineBytes: 400 * MIB,
      orphanBytes: 420 * MIB,
      reclaimableEstimateBytes: health.reclaimableEstimateBytes,
      activeOperationsCount: 1,
      orphanCount: 1,
      parkedResidentsCount: 0,
      loadedModelsCount: 1,
      totalProcessCount: 4,
    },
    groups: [],
    coreServices: [],
    tasks: [],
    models: [],
    processes: [],
    policy: DEFAULT_RESOURCE_POLICY,
  };
  return {
    getHealth: vi.fn(async () => health),
    getSnapshot: vi.fn(async () => snapshot),
    runAction: vi.fn(async (req) => ({
      ok: true,
      action: req.action,
      affectedCount: 1,
      reclaimedBytesEstimate: 420 * MIB,
    })),
    getPolicy: vi.fn(async () => DEFAULT_RESOURCE_POLICY),
    setPolicy: vi.fn(async (policy) => policy),
    exportSnapshot: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/snapshot.json",
      filename: "snapshot.json",
      sizeBytes: 128,
    })),
  };
}

describe("Mobile 390px touch-reachable controls and viewport-clamped popovers", () => {
  it("renders an explicit accessible Edit button beside the profile name without data-voice-risk='never'", () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AccountProfileHero
              account={{
                avatar_image: "",
                background_image: "",
                bio: "",
                bio_user_managed: false,
                email: "alice@example.invalid",
                name: "Alice Chen",
                name_user_managed: false,
                organization: "",
                organization_user_managed: false,
              }}
              client={runtime.client}
              onChangeAccountClick={vi.fn()}
              onChangePasswordClick={vi.fn()}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editButton = screen.getByTestId("account-profile-edit-name-button");
    expect(editButton).toHaveAttribute("aria-label", "Edit name");
    expect(editButton).toHaveClass("min-h-8", "min-w-8");
    expect(editButton).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(editButton);
    const input = screen.getByRole("textbox", { name: "Display name" });
    expect(input).toHaveValue("Alice Chen");
  });

  it("fits the critical resource popover below its trigger and keeps keyboard access on resize", async () => {
    const client = makeCriticalResourceClient();
    render(
      <MemoryRouter>
        <div className="app-shell">
          <ResourceHealthCapsule
            client={client}
            compact
            tenantId="tenant-northstar"
          />
          <ResourceHealthCapsule client={client} tenantId="tenant-northstar" />
        </div>
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getAllByTestId("resource-health-capsule")).toHaveLength(2),
    );
    const triggers = screen.getAllByTestId("resource-health-capsule");
    const trigger = triggers[0]!;
    const wideTrigger = triggers[1]!;
    expect(trigger).toHaveClass("w-7", "h-7", "p-0");
    const compactWidth = vi
      .spyOn(trigger, "offsetWidth", "get")
      .mockReturnValue(28);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
      new DOMRect(320, 8, 28, 28),
    );
    trigger.focus();
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("resource-health-popover");
    expect(popover).toHaveClass("max-w-[calc(100vw-24px)]");
    expect(popover).toHaveClass("overflow-y-auto", "overscroll-contain");
    expect(popover.style.maxHeight).toBe("calc(100dvh - 56px)");
    expect(popover).toHaveFocus();

    const viewAll = screen.getByTestId("popover-view-all");
    const reveal = vi.spyOn(viewAll, "scrollIntoView");
    viewAll.focus();
    compactWidth.mockReturnValue(0);
    vi.spyOn(wideTrigger, "offsetWidth", "get").mockReturnValue(120);
    vi.spyOn(wideTrigger, "getBoundingClientRect").mockReturnValue(
      new DOMRect(680, 16, 120, 28),
    );
    fireEvent.resize(window);
    expect(popover.style.maxHeight).toBe("calc(100dvh - 64px)");
    expect(viewAll).toHaveFocus();
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    fireEvent.keyDown(viewAll, { key: "Escape" });
    await waitFor(() => expect(wideTrigger).toHaveFocus());
    expect(popover).not.toBeInTheDocument();
  });

  it("reveals hover-only ReplyTelemetryFooter on touch devices with >= 32px hit targets", () => {
    const message: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Helper",
        id: "agent-1",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-touch-1",
      message_kind: "conversation",
      raw_message: "Telemetry test",
      room_id: "room-1",
      segments: [{ content: "Telemetry test", type: "text" }],
      tenant_id: "tenant-1",
    };

    render(
      <ReplyTelemetryFooter
        message={message}
        telemetry={{
          duration_ms: 1200,
          final: true,
          model: "gpt-5.4",
          output_tokens: 120,
          total_tokens: 420,
        }}
        visibility="hover"
      />,
    );

    const footer = screen.getByTestId("reply-telemetry-footer");
    expect(footer).toHaveClass(
      "[@media(hover:none)]:opacity-100",
      "focus-within:opacity-100",
    );
    const trigger = screen.getByTestId("reply-telemetry-trigger");
    expect(trigger).toHaveClass("min-h-8", "min-w-8");
  });

  it("keeps hover-only refresh and process-tree row controls touch-reachable with >= 32px hit targets", () => {
    const settingsDir = path.dirname(fileURLToPath(import.meta.url));
    const featuresDir = path.resolve(settingsDir, "..");

    const wikiHome = readFileSync(
      path.join(featuresDir, "wiki/wiki-home-page.tsx"),
      "utf8",
    );
    expect(wikiHome).toContain("[@media(hover:none)]:opacity-100");
    expect(wikiHome).toContain("focus-within:opacity-100");
    expect(wikiHome).toContain("size-8 min-h-8 min-w-8");

    const processTree = readFileSync(
      path.join(featuresDir, "resource-manager/expert-process-tree.tsx"),
      "utf8",
    );
    expect(processTree).toContain("[@media(hover:none)]:opacity-100");
    expect(processTree).toContain("[@media(hover:none)]:pointer-events-auto");
    expect(processTree).toContain("focus-within:opacity-100");
    expect(processTree).toContain("min-h-8 min-w-8");
  });
});
