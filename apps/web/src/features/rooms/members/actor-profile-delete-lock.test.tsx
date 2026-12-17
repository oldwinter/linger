import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentProfileContent } from "./actor-profile";

describe("AgentProfileContent DeleteAgentDialog double-click lock (#1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("sends DELETE /v0/tenants/{tenantId}/agents/{agentId} only once on same-frame double click", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const deletableAgent = runtime.seed.tenantAgents.find(
      (agent) => agent.agent_type !== "anotherme",
    )!;
    let resolveDelete!: (v: unknown) => void;
    const deleteSpy = vi.fn(
      () => new Promise((resolve) => (resolveDelete = resolve)),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      deleteSpy,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/rooms`]}>
            <Routes>
              <Route
                element={
                  <Suspense fallback={null}>
                    <AgentProfileContent
                      actor={deletableAgent.actor}
                      tenantId={tenantId}
                    />
                  </Suspense>
                }
                path="/t/:tenantId/rooms"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const openDeleteBtn = await screen.findByRole("button", {
      name: /Remove Agent/i,
    });
    fireEvent.click(openDeleteBtn);

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: /Remove Agent/i,
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    resolveDelete(undefined);
  });
});
