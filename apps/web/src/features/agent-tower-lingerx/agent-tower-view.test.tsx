import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, it, vi } from "vitest";
import { LiveStudioPage } from "../live-studio/live-studio-page";
import { TeamHubRuntimeProvider } from "../teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

vi.mock("./stage-controller", () => ({
  AgentTowerStageController: class {
    constructor() {
      throw new Error("WebGL2 graphics context unavailable");
    }
  },
}));

it("keeps a failed 3D mount private and can return directly to the original Studio", async () => {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[`/t/${runtime.seed.tenant.id}/studio#tower`]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<LiveStudioPage />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    const fallback = await screen.findByTestId("agent-tower-webgl-fallback");
    expect(fallback.textContent).not.toMatch(/WebGL|graphics context|GPU/i);
    fireEvent.click(within(fallback).getByRole("link"));
    expect(await screen.findByTestId("live-studio-page")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-tower-webgl-fallback")).toBeNull();
  } finally {
    unmount();
    client.clear();
  }
});
