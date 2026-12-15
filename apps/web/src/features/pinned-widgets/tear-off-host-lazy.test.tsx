import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const livePanelModuleLoader = vi.fn();

vi.mock("./live-panel-floating-host", () => ({
  LivePanelFloatingHost: () => {
    livePanelModuleLoader();
    return <div data-testid="mock-live-panel-floating-host" />;
  },
}));

import {
  closeFloatingLivePanel,
  openFloatingLivePanel,
} from "./live-panel-floating-store";
import { TearOffHost } from "./tear-off-host";

describe("Wave 1D C-24 TearOffHost lazy live-panel-floating-host gating", () => {
  afterEach(() => {
    closeFloatingLivePanel();
    livePanelModuleLoader.mockClear();
  });

  it("does not mount live-panel-floating-host on boot in an idle browser room, and mounts on openFloatingLivePanel", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient();

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TearOffHost rooms={[]} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(livePanelModuleLoader).not.toHaveBeenCalled();
      expect(screen.queryByTestId("mock-live-panel-floating-host")).toBeNull();

      act(() => {
        openFloatingLivePanel(tenantId, "widget-1");
      });

      expect(
        await screen.findByTestId("mock-live-panel-floating-host"),
      ).toBeInTheDocument();
      expect(livePanelModuleLoader).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });
});
